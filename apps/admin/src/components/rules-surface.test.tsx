// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RulesSurface } from "./rules-surface";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en", resolvedLanguage: "en" }, t: (key: string) => key }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }), usePathname: () => "/agent/rules", useSearchParams: () => new URLSearchParams() }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const rules = ["First", "Second", "Third"].map((title, sortOrder) => ({ id: title.toLowerCase(), title, content: `${title} rule`, active: true, sortOrder, createdAt: "2026-09-01T12:00:00Z" }));

function setup(role = "business_owner") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["businesses"], { businesses: [{ businessId: "business", active: true, role }] });
  client.setQueryData(["rules", "business"], rules);
  const fetchMock = vi.fn(async () => Response.json(rules));
  vi.stubGlobal("fetch", fetchMock);
  render(<QueryClientProvider client={client}><RulesSurface /></QueryClientProvider>);
  return fetchMock;
}

function row(title: string): HTMLElement {
  return screen.getByText(title).closest("tr")!;
}

describe("rules drag and drop", () => {
  it("reorders a rule dropped below another through its grab handle", async () => {
    const fetchMock = setup();
    const first = row("First");
    const third = row("Third");
    third.getBoundingClientRect = () => ({ top: 0, height: 40, bottom: 40, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) });
    const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };

    fireEvent.pointerDown(first.querySelector("[title='actions.dragToReorder']")!);
    expect(first.getAttribute("draggable")).toBe("true");
    fireEvent.dragStart(first, { dataTransfer });
    // jsdom has no DragEvent, so the pointer position has to be set by hand.
    const dragOver = createEvent.dragOver(third, { dataTransfer });
    Object.defineProperty(dragOver, "clientY", { value: 30 });
    fireEvent(third, dragOver);
    fireEvent.drop(third, { dataTransfer });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("/api/rules"), expect.objectContaining({ method: "PATCH", body: JSON.stringify({ ruleIds: ["second", "third", "first"] }) })));
  });

  it("keeps rows undraggable until the handle is held, and hides handles from read-only members", () => {
    setup();
    expect(row("First").getAttribute("draggable")).toBe("false");
    cleanup();
    setup("business_member");
    expect(screen.queryByTitle("actions.dragToReorder")).toBeNull();
  });
});

describe("rules loading states", () => {
  const skeletons = (selector: string) => document.querySelectorAll(`${selector} [data-slot="skeleton"]`).length;
  function renderPending({ workspace, role = "business_owner" }: { workspace: boolean; role?: string }) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    if (workspace) client.setQueryData(["businesses"], { businesses: [{ businessId: "business", active: true, role }] });
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    render(<QueryClientProvider client={client}><RulesSurface /></QueryClientProvider>);
  }

  it("shows the page title, the real column headings and placeholders for the header controls while the workspace loads", () => {
    renderPending({ workspace: false });
    expect(screen.getByRole("heading", { name: "sections.rules.title" })).toBeTruthy();
    expect(screen.queryByText("loading.workspace")).toBeNull();
    expect(screen.getByText("table.title")).toBeTruthy();
    expect(skeletons("tbody")).toBe(70);
    expect(screen.getByText("sections.rules.addKnowledge")).toBeTruthy();
  });

  it("keeps the real header and shows placeholder rows, button and pagination while the rules load", () => {
    renderPending({ workspace: true });
    expect(screen.getByText("table.title")).toBeTruthy();
    expect(screen.getByText("table.channel")).toBeTruthy();
    // The channel placeholder holds the label most rules show, hidden.
    expect(document.querySelector("tbody")?.textContent).toContain("sections.rules.fields.channel.all");
    expect(document.querySelector("tbody")?.getAttribute("aria-busy")).toBe("true");
    expect(skeletons("tbody")).toBe(70);
    // The header's button and pagination, and each row's channel label.
    expect(skeletons('[aria-hidden="true"]')).toBe(17);
    expect(screen.queryByText("sections.rules.emptyState")).toBeNull();
    expect(screen.queryByRole("button", { name: /sections.rules.addKnowledge/ })).toBeNull();
  });

  it("leaves out the drag handle column and the add button for read-only members while the rules load", () => {
    renderPending({ workspace: true, role: "viewer" });
    expect(skeletons("tbody")).toBe(60);
    expect(screen.queryByText("sections.rules.addKnowledge")).toBeNull();
  });

  it("shows the add button and the search box once the rules have loaded", () => {
    setup();
    expect(screen.getByRole("textbox", { name: "tableSearch.rules" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /sections.rules.addKnowledge/ })).toBeTruthy();
    expect(skeletons("tbody")).toBe(0);
  });
});

describe("one agent's rules", () => {
  it("reads and reorders the rules of the agent it's given", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(["businesses"], { businesses: [{ businessId: "business", active: true, role: "business_owner" }] });
    const fetchMock = vi.fn(async () => Response.json(rules));
    vi.stubGlobal("fetch", fetchMock);
    render(<QueryClientProvider client={client}><RulesSurface agentId="agent-2" /></QueryClientProvider>);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/rules?businessId=business&agentId=agent-2", expect.anything()));
    const first = (await screen.findByText("First")).closest("tr")!;
    const third = row("Third");
    third.getBoundingClientRect = () => ({ top: 0, height: 40, bottom: 40, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) });
    const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
    fireEvent.pointerDown(first.querySelector("[title='actions.dragToReorder']")!);
    fireEvent.dragStart(first, { dataTransfer });
    const dragOver = createEvent.dragOver(third, { dataTransfer });
    Object.defineProperty(dragOver, "clientY", { value: 30 });
    fireEvent(third, dragOver);
    fireEvent.drop(third, { dataTransfer });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/rules?businessId=business&agentId=agent-2", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ agentId: "agent-2", ruleIds: ["second", "third", "first"] }) })));
  });
});

describe("rule channels", () => {
  const scoped = [...rules.slice(0, 2), { ...rules[2]!, channel: "sms" }];

  function render2() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(["businesses"], { businesses: [{ businessId: "business", active: true, role: "business_owner" }] });
    client.setQueryData(["rules", "business"], scoped);
    const fetchMock = vi.fn(async () => Response.json(scoped));
    vi.stubGlobal("fetch", fetchMock);
    render(<QueryClientProvider client={client}><RulesSurface /></QueryClientProvider>);
    return fetchMock;
  }

  it("badges a rule kept to one channel, and says the others apply on every channel", () => {
    render2();
    expect(row("Third").textContent).toContain("sections.rules.fields.channel.sms");
    expect(row("First").textContent).toContain("sections.rules.fields.channel.all");
    expect(row("First").textContent).not.toContain("sections.rules.fields.channel.sms");
  });

  it("keeps a rule's channel when it's edited, and adds new rules for every channel", async () => {
    const fetchMock = render2();
    fireEvent.click(row("Third"));
    fireEvent.click(await screen.findByRole("button", { name: "actions.save" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/rules?businessId=business", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ ruleId: "third", title: "Third", content: "Third rule", channel: "sms" }) })));

    fireEvent.click(screen.getByRole("button", { name: /sections.rules.addKnowledge/ }));
    fireEvent.change(await screen.findByPlaceholderText("sections.rules.fields.title.placeholder"), { target: { value: "Late" } });
    fireEvent.change(screen.getByPlaceholderText("sections.rules.fields.content.placeholder"), { target: { value: "Say we close at six." } });
    fireEvent.click(screen.getByRole("button", { name: "actions.add" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/rules?businessId=business", expect.objectContaining({ method: "POST", body: JSON.stringify({ title: "Late", content: "Say we close at six.", channel: null }) })));
  });
});

describe("rule dialog mobile scrolling", () => {
  it("constrains the dialog and textarea so long rules scroll inside while keeping actions pinned", async () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: /sections.rules.addKnowledge/ }));
    const textarea = await screen.findByPlaceholderText("sections.rules.fields.content.placeholder");
    const dialog = screen.getByRole("dialog");
    expect(dialog.className).toContain("overflow-x-hidden");
    expect(dialog.className).toContain("overflow-y-auto");
    const popup = textarea.closest('[data-slot="dialog-content"]')!;
    expect(popup.className).toContain("max-h-[calc(100dvh-2rem)]");
    expect(popup.className).toContain("grid-rows-[auto_minmax(0,1fr)]");

    const form = textarea.closest("form")!;
    expect(form.className).toContain("min-h-0");
    const scrollWrapper = textarea.closest("div.overflow-y-auto")!;
    expect(scrollWrapper.parentElement).toBe(form);
    expect(scrollWrapper.className).toContain("min-h-0");

    const footer = form.querySelector('[data-slot="dialog-footer"]')!;
    expect(footer.parentElement).toBe(form);
    expect(scrollWrapper.contains(footer)).toBe(false);

    expect(textarea.className).toContain("max-h-[40dvh]");
    expect(textarea.className).toContain("overflow-y-auto");
  });
});
