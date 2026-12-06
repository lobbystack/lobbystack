// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LiveApiKeysSurface } from "./live-api-keys-surface";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en", resolvedLanguage: "en" } }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

/** Sets a permission row to a level, through its select. */
async function choose(user: ReturnType<typeof userEvent.setup>, resource: string, level: string) {
  await user.click(screen.getByRole("combobox", { name: `apiKeys.permissions.resources.${resource}.name` }));
  await user.click(await screen.findByRole("option", { name: `apiKeys.permissions.levels.${level}` }));
}

const level = (scope: ReturnType<typeof within>, resource: string) => scope.getByRole("combobox", { name: `apiKeys.permissions.resources.${resource}.name` }).textContent;

const clients: QueryClient[] = [];
afterEach(() => { cleanup(); clients.forEach((client) => client.clear()); clients.length = 0; vi.unstubAllGlobals(); });

function setup(role: string, initialKeys: Array<Record<string, unknown>> = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  clients.push(client);
  client.setQueryData(["businesses"], { businesses: [{ businessId: "business-1", name: "Salon", active: true, role }] });
  let keys: Array<Record<string, unknown>> = initialKeys;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as { name: string; scopes: string[] };
      keys = keys.map((key) => ({ ...key, ...body }));
      return Response.json({ apiKey: keys[0] });
    }
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { name: string; scopes: string[] };
      const apiKey = { id: "k1", name: body.name, prefix: "lsk_1a2b3c4d", scopes: body.scopes, createdAt: "2026-09-27T12:00:00.000Z", createdBy: null, lastUsedAt: null, revokedAt: null };
      keys = [apiKey];
      return Response.json({ key: "lsk_1a2b3c4d_secretsecretsecretsecretsecret12", apiKey }, { status: 201 });
    }
    if (url.startsWith("/api/api-keys")) return Response.json({ keys });
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<QueryClientProvider client={client}><LiveApiKeysSurface /></QueryClientProvider>);
  return fetchMock;
}

describe("API keys settings", () => {
  it("tells viewers that only owners and admins manage keys", async () => {
    const fetchMock = setup("viewer");
    expect(await screen.findByText("apiKeys.restricted.title")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining("/api/api-keys"), expect.anything());
  });

  it("creates a key with the chosen scopes and shows it once", async () => {
    const user = userEvent.setup();
    const fetchMock = setup("business_owner");
    expect(await screen.findByText("apiKeys.empty")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /apiKeys.create.action/ }));
    await user.type(screen.getByLabelText("apiKeys.create.nameLabel"), "Zapier");
    await user.click(screen.getByRole("button", { name: "apiKeys.create.submit" }));
    expect((await screen.findByTestId("secret-value")).textContent).toBe("lsk_1a2b3c4d_secretsecretsecretsecretsecret12");
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ name: "Zapier", scopes: ["calls:read", "contacts:read", "appointments:read", "messages:read", "business:read"] });
    await user.click(screen.getByRole("button", { name: "apiKeys.created.done" }));
    await waitFor(() => expect(screen.queryByTestId("secret-value")).toBeNull());
    expect(await screen.findByText("Zapier")).toBeTruthy();
  });

  it("shows an error and creates nothing when the name is empty or no access is chosen", async () => {
    const user = userEvent.setup();
    const fetchMock = setup("business_owner");
    await screen.findByText("apiKeys.empty");
    await user.click(screen.getByRole("button", { name: /apiKeys.create.action/ }));
    await user.click(screen.getByRole("button", { name: "apiKeys.create.submit" }));
    expect(screen.getByText("apiKeys.create.nameRequired")).toBeTruthy();
    expect(screen.getByLabelText("apiKeys.create.nameLabel").getAttribute("aria-invalid")).toBe("true");
    expect(screen.queryByText("apiKeys.create.scopesRequired")).toBeNull();
    await user.type(screen.getByLabelText("apiKeys.create.nameLabel"), "Zapier");
    for (const resource of ["business", "calls", "contacts", "appointments", "messages"]) await choose(user, resource, "none");
    await user.click(screen.getByRole("button", { name: "apiKeys.create.submit" }));
    expect(screen.getByText("apiKeys.create.scopesRequired")).toBeTruthy();
    expect(screen.queryByText("apiKeys.create.nameRequired")).toBeNull();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("creates the key with Enter in the name field", async () => {
    const user = userEvent.setup();
    const fetchMock = setup("business_owner");
    await screen.findByText("apiKeys.empty");
    await user.click(screen.getByRole("button", { name: /apiKeys.create.action/ }));
    await user.type(screen.getByLabelText("apiKeys.create.nameLabel"), "Zapier{Enter}");
    await screen.findByTestId("secret-value");
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true);
  });

  it("lists each key by name with one line about it, and neither its key nor its scopes", async () => {
    setup("business_owner", [
      { id: "k1", name: "Zapier", prefix: "lsk_1a2b3c4d", scopes: ["calls:read", "contacts:write"], createdAt: "2026-09-27T12:00:00.000Z", createdBy: { userId: "u1", name: "Ada", email: "ada@example.com" }, lastUsedAt: null, revokedAt: null },
      { id: "k2", name: "Old sync", prefix: "lsk_9f8e7d6c", scopes: ["calls:read"], createdAt: "2026-09-01T12:00:00.000Z", createdBy: null, lastUsedAt: "2026-09-02T12:00:00.000Z", revokedAt: "2026-09-03T12:00:00.000Z" },
    ]);
    const list = await screen.findByRole("list", { name: "apiKeys.title" });
    const [live, revoked] = within(list).getAllByRole("listitem");
    expect(within(live!).getByText("Zapier")).toBeTruthy();
    expect(within(live!).getByText("apiKeys.createdBy")).toBeTruthy();
    expect(within(live!).getByText("apiKeys.neverUsed")).toBeTruthy();
    expect(within(live!).getByRole("button", { name: "apiKeys.update.action" })).toBeTruthy();
    expect(within(live!).getByRole("button", { name: "apiKeys.revoke.action" }).className).toContain("text-destructive");
    // A revoked key stays, with when it was revoked, and nothing to do.
    expect(within(revoked!).getByText("apiKeys.createdOn")).toBeTruthy();
    expect(within(revoked!).getByText("apiKeys.revoked")).toBeTruthy();
    expect(within(revoked!).queryByRole("button")).toBeNull();
    expect(list.textContent).not.toContain("lsk_");
    expect(list.textContent).not.toContain("calls:read");
  });

  it("updates a key's name and scopes in the create dialog, filled in with the key's", async () => {
    const user = userEvent.setup();
    const fetchMock = setup("business_admin", [{ id: "k1", name: "Zapier", prefix: "lsk_1a2b3c4d", scopes: ["calls:read", "contacts:write"], createdAt: "2026-09-27T12:00:00.000Z", createdBy: null, lastUsedAt: null, revokedAt: null }]);
    await user.click(await screen.findByRole("button", { name: "apiKeys.update.action" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("apiKeys.update.title")).toBeTruthy();
    expect((within(dialog).getByLabelText("apiKeys.create.nameLabel") as HTMLInputElement).value).toBe("Zapier");
    // Each row shows the key's level: write includes read, and a row without a scope is None.
    expect(level(within(dialog), "calls")).toContain("apiKeys.permissions.levels.read");
    expect(level(within(dialog), "contacts")).toContain("apiKeys.permissions.levels.write");
    expect(level(within(dialog), "messages")).toContain("apiKeys.permissions.levels.none");
    await user.clear(within(dialog).getByLabelText("apiKeys.create.nameLabel"));
    await user.type(within(dialog).getByLabelText("apiKeys.create.nameLabel"), "CRM sync");
    await choose(user, "contacts", "none");
    await user.click(within(dialog).getByRole("button", { name: "apiKeys.update.submit" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(patch?.[0]).toBe("/api/api-keys/k1?businessId=business-1");
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ name: "CRM sync", scopes: ["calls:read"] });
    expect(await screen.findByText("CRM sync")).toBeTruthy();
    // No key is shown, since it didn't change.
    expect(screen.queryByTestId("secret-value")).toBeNull();
  });
});

describe("API key permissions", () => {
  const all = ["business:read", "business:write", "calls:read", "contacts:read", "contacts:write", "appointments:read", "appointments:write", "messages:read", "messages:write", "knowledge:read", "knowledge:write", "webhooks:manage", "billing:manage", "phone_numbers:manage", "team:manage"];

  it("lists one row per resource with the levels its scopes allow, and a description on focus", async () => {
    const user = userEvent.setup();
    setup("business_owner");
    await screen.findByText("apiKeys.empty");
    await user.click(screen.getByRole("button", { name: /apiKeys.create.action/ }));
    const dialog = await screen.findByRole("dialog");
    const rows = within(within(dialog).getByRole("list")).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual(["business", "calls", "contacts", "appointments", "messages", "knowledge", "phoneNumbers", "webhooks", "billing", "team"].map((id) => expect.stringContaining(`apiKeys.permissions.resources.${id}.name`)));
    await user.click(within(dialog).getByRole("combobox", { name: "apiKeys.permissions.resources.calls.name" }));
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual(["apiKeys.permissions.levels.none", "apiKeys.permissions.levels.read"]);
    await user.keyboard("{Escape}");
    await user.click(within(dialog).getByRole("combobox", { name: "apiKeys.permissions.resources.team.name" }));
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual(["apiKeys.permissions.levels.none", "apiKeys.permissions.levels.manage"]);
    await user.keyboard("{Escape}");
    within(dialog).getAllByRole("button", { name: "apiKeys.permissions.about" })[1]!.focus();
    expect(await screen.findByText("apiKeys.permissions.resources.calls.description")).toBeTruthy();
  });

  it("sends Write as read and write, and All as every offered scope", async () => {
    const user = userEvent.setup();
    const fetchMock = setup("business_owner");
    await screen.findByText("apiKeys.empty");
    await user.click(screen.getByRole("button", { name: /apiKeys.create.action/ }));
    await user.type(screen.getByLabelText("apiKeys.create.nameLabel"), "Zapier");
    await choose(user, "knowledge", "write");
    await choose(user, "calls", "none");
    await choose(user, "webhooks", "manage");
    await user.click(screen.getByRole("button", { name: "apiKeys.create.submit" }));
    await screen.findByTestId("secret-value");
    let post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body)).scopes).toEqual(["business:read", "contacts:read", "appointments:read", "messages:read", "knowledge:read", "knowledge:write", "webhooks:manage"]);
    await user.click(screen.getByRole("button", { name: "apiKeys.created.done" }));
    fetchMock.mockClear();
    await user.click(await screen.findByRole("button", { name: /apiKeys.create.action/ }));
    await user.type(screen.getByLabelText("apiKeys.create.nameLabel"), "Everything");
    await user.click(screen.getByRole("combobox", { name: "apiKeys.create.scopesLabel" }));
    await user.click(await screen.findByRole("option", { name: "apiKeys.permissions.modes.all" }));
    expect(screen.queryByRole("combobox", { name: "apiKeys.permissions.resources.calls.name" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "apiKeys.create.submit" }));
    await screen.findByTestId("secret-value");
    post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body)).scopes).toEqual(all);
  });

  it("opens a key that holds every scope on All, and keeps its scopes when switched to Restricted", async () => {
    const user = userEvent.setup();
    const fetchMock = setup("business_owner", [{ id: "k1", name: "Everything", prefix: "lsk_1a2b3c4d", scopes: all, createdAt: "2026-09-27T12:00:00.000Z", createdBy: null, lastUsedAt: null, revokedAt: null }]);
    await user.click(await screen.findByRole("button", { name: "apiKeys.update.action" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("combobox", { name: "apiKeys.create.scopesLabel" }).textContent).toContain("apiKeys.permissions.modes.all");
    await user.click(within(dialog).getByRole("combobox", { name: "apiKeys.create.scopesLabel" }));
    await user.click(await screen.findByRole("option", { name: "apiKeys.permissions.modes.restricted" }));
    expect(level(within(dialog), "business")).toContain("apiKeys.permissions.levels.write");
    expect(level(within(dialog), "team")).toContain("apiKeys.permissions.levels.manage");
    await choose(user, "business", "read");
    await user.click(within(dialog).getByRole("button", { name: "apiKeys.update.submit" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(JSON.parse(String(patch?.[1]?.body)).scopes).toEqual(all.filter((scope) => scope !== "business:write"));
  });
});

describe("API keys loading state", () => {
  const skeletons = () => document.querySelectorAll('[data-slot="skeleton"]').length;
  function renderPending(workspace: boolean) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); clients.push(client);
    if (workspace) client.setQueryData(["businesses"], { businesses: [{ businessId: "business-1", name: "Salon", active: true, role: "business_owner" }] });
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    render(<QueryClientProvider client={client}><LiveApiKeysSurface /></QueryClientProvider>);
  }

  it.each([["the workspace", false], ["the keys", true]])("shows the section as a placeholder while %s load", (_, workspace) => {
    renderPending(workspace);
    // The page header names the page and holds the Create button's placeholder, so the section repeats neither.
    expect(screen.queryByText("apiKeys.title")).toBeNull();
    expect(document.querySelectorAll("li").length).toBe(2);
    // A name, a line and two buttons for each of two keys.
    expect(skeletons()).toBe(2 * 4);
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText("apiKeys.empty")).toBeNull();
  });

  it("turns the section real together once the keys have loaded", async () => {
    setup("business_owner");
    expect(await screen.findByRole("button", { name: "apiKeys.create.action" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "apiKeys.title" })).toBeNull();
    expect(skeletons()).toBe(0);
  });
});
