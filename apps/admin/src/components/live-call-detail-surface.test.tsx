// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LiveCallDetailSurface } from "./live-call-detail-surface";
import { createRecordedBrowserTelemetry } from "@/lib/telemetry-testing";

const telemetryRef = vi.hoisted(() => ({ current: null as ReturnType<typeof createRecordedBrowserTelemetry> | null }));
vi.mock("@/components/product-analytics", () => ({ useTelemetry: () => telemetryRef.current!.telemetry }));
vi.mock("react-i18next", async () => {
  const { cloneElement } = await import("react");
  // Renders the email link Trans wraps, with its value as the text.
  const Trans = ({ components, values }: { components: { email: React.ReactElement }; values: { value: string } }) => cloneElement(components.email, {}, values.value);
  return { Trans, useTranslation: () => ({ i18n: { language: "en" }, t: (key: string) => key }) };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), usePathname: () => "/calls/call-1" }));

const clients: QueryClient[] = [];
beforeEach(() => { telemetryRef.current = createRecordedBrowserTelemetry(); });
afterEach(() => { cleanup(); clients.forEach((client) => client.clear()); clients.length = 0; vi.unstubAllGlobals(); });

const skeletons = () => document.querySelectorAll('[data-slot="skeleton"]').length;
const hidden = (text: string) => screen.getByText(text).className.includes("invisible");

const TIMELINE = [{ type: "received", at: "2026-09-01T12:00:00Z", status: "done" }, { type: "connected", at: "2026-09-01T12:00:05Z", status: "done" }, { type: "completed", at: "2026-09-01T12:05:00Z", status: "done" }];

function renderCall({ workspace = true, detail = false, timeline = [] as typeof TIMELINE, followUpTasks = [] as Array<Record<string, unknown>>, transcript = [] as Array<Record<string, unknown>>, insights = null as Record<string, unknown> | null }: { workspace?: boolean; detail?: boolean; timeline?: typeof TIMELINE; followUpTasks?: Array<Record<string, unknown>>; transcript?: Array<Record<string, unknown>>; insights?: Record<string, unknown> | null } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }); clients.push(client);
  if (workspace) client.setQueryData(["businesses"], { businesses: [{ businessId: "business", active: true }] });
  if (detail) client.setQueryData(["call", "business", "call-1"], {
    call: { id: "call-1", legacyConvexId: null, providerCallId: "CA1", provider: "twilio", transport: "voice", status: "completed", disposition: null, transferState: null, startedAt: "2026-09-01T12:00:00Z", endedAt: "2026-09-01T12:05:00Z", providerDurationSeconds: 300, gatewaySessionId: null },
    contact: { name: "Ada Lovelace", phone: null, email: null },
    outcome: { kind: "none" }, summary: null, insights, actions: [], timeline, transcript, recording: { state: "missing" }, appointments: [], followUpTasks,
  });
  else vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  render(<QueryClientProvider client={client}><LiveCallDetailSurface callId="call-1" /></QueryClientProvider>);
}

describe("call detail loading state", () => {
  it.each([["the workspace", false], ["the call", true]])("keeps the back link and shows the rest of the page as placeholders while %s load", (_, workspace) => {
    renderCall({ workspace });
    expect(screen.getByRole("link", { name: "detail.backToList" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    // The title, four metadata fields (a label and a value each), the events heading, three events (a marker, a label and a date each), three tabs, and the Details tab: four headings, the outcome line, insights placeholders (intent, sentiment, two subheadings, two facts, one next step), one action (an icon and a line), the follow-up line and one call information row (a label and a value).
    expect(skeletons()).toBe(1 + 4 * 2 + 1 + 3 * 3 + 3 + 4 + 1 + 7 + 2 + 1 + 2);
    for (const text of ["detail.metadata.from", "detail.metadata.id", "detail.events.title", "detail.events.received", "detail.tabs.transcript", "detail.tabs.details", "detail.details.outcomeTitle", "detail.insights.keyFactsTitle", "detail.insights.nextStepsTitle", "detail.actions.title", "detail.details.followUpTitle_one", "detail.details.callInfoTitle"]) expect(hidden(text)).toBe(true);
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByText("detail.notFound")).toBeNull();
  });

  it("swaps the placeholders for the real page once the call has loaded, with Details first and open", () => {
    renderCall({
      detail: true,
      insights: {
        intent: "book",
        keyFacts: ["Needs a Friday afternoon slot"],
        nextSteps: ["Send intake form"],
        sentimentStart: "neutral",
        sentimentEnd: "positive",
      },
    });
    expect(skeletons()).toBe(0);
    expect(screen.getByRole("heading", { level: 1, name: "Ada Lovelace" })).toBeTruthy();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["detail.tabs.details", "detail.tabs.transcript", "detail.tabs.recording"]);
    expect(screen.getByRole("tab", { name: "detail.tabs.details", selected: true })).toBeTruthy();
    expect(screen.getByText("detail.insights.intent.book")).toBeTruthy();
    expect(screen.getByText("detail.insights.sentiment.neutral_positive")).toBeTruthy();
    expect(screen.getByText("Needs a Friday afternoon slot")).toBeTruthy();
    expect(screen.getByText("Send intake form")).toBeTruthy();
  });
});

describe("call follow-up", () => {
  it("shows a callback email with a mail link", () => {
    renderCall({ detail: true, followUpTasks: [{ id: "task-1", kind: "voice_message", status: "open", title: "Voice message from Ada", body: "Callback email: ada@example.com\n\nWants a quote.", request: null, requested: null, appointment: null, createdAt: "2026-09-01T12:04:00Z" }] });
    expect(screen.getByRole("link", { name: "ada@example.com" }).getAttribute("href")).toBe("mailto:ada@example.com");
    expect(screen.getByText("Wants a quote.")).toBeTruthy();
  });

  // A caller gives the address, so one that would add recipients or a body to the mail shows as text only.
  it("shows a callback email that isn't one plain address without a link", () => {
    renderCall({ detail: true, followUpTasks: [{ id: "task-1", kind: "voice_message", status: "open", title: "Voice message from Ada", body: "Callback email: ada@example.com?cc=eve@example.com&body=Refund\n\nWants a quote.", request: null, requested: null, appointment: null, createdAt: "2026-09-01T12:04:00Z" }] });
    expect(screen.getByText("ada@example.com?cc=eve@example.com&body=Refund")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /ada@example\.com/ })).toBeNull();
  });
});

describe("call events timeline", () => {
  it("gives each event an equal column that wraps its label and date, so a phone shows all three", () => {
    renderCall({ detail: true, timeline: TIMELINE });
    const timeline = document.querySelector<HTMLElement>("[data-slot='call-timeline']")!;
    expect(timeline.className.split(" ")).toContain("grid");
    expect(timeline.className).not.toContain("overflow-x-auto");
    expect(timeline.style.gridTemplateColumns).toBe("repeat(3, minmax(0px, 1fr))");
    const columns = [...timeline.children];
    expect(columns.map((column) => column.textContent?.split("detail.events.")[1]?.replace(/Sep.*$/, ""))).toEqual(["received", "connected", "completed"]);
    for (const column of columns) expect(column.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "text-center"]));
    expect(screen.getByText("detail.events.completed").className).not.toContain("whitespace-nowrap");
    // A line joins each event to the next, and none follows the last.
    expect(columns.map((column) => column.querySelectorAll("[aria-hidden='true'].bg-border").length)).toEqual([1, 1, 0]);
  });
});

describe("call detail tab and URL", () => {
  afterEach(() => { window.history.replaceState({}, "", "/"); });

  it("opens the tab the URL names", async () => {
    window.history.replaceState({}, "", "/calls/call-1?tab=transcript");
    renderCall({ detail: true });
    expect(await screen.findByRole("tab", { name: "detail.tabs.transcript", selected: true })).toBeTruthy();
  });

  it("shows when each transcript line started and marks a line the caller cut off", async () => {
    window.history.replaceState({}, "", "/calls/call-1?tab=transcript");
    const line = { confidence: null, final: true, createdAt: "2026-09-01T12:00:20Z" };
    renderCall({ detail: true, transcript: [
      { ...line, id: "t1", sequence: 1, speaker: "assistant", text: "I can book you in for Tuesday at", startedAt: "2026-09-01T12:00:02Z", interrupted: true },
      { ...line, id: "t2", sequence: 2, speaker: "caller", text: "Actually, Wednesday.", startedAt: "2026-09-01T12:00:04Z", interrupted: false },
      // Saved before start times were recorded: no time, rather than when it was saved.
      { ...line, id: "t3", sequence: 3, speaker: "assistant", text: "Wednesday works.", startedAt: null, interrupted: false },
    ] });
    await screen.findByText("Actually, Wednesday.");
    expect([...document.querySelectorAll("time")].map((time) => time.getAttribute("datetime"))).toEqual(["2026-09-01T12:00:02Z", "2026-09-01T12:00:04Z"]);
    expect(screen.getAllByText("detail.transcript.interrupted")).toHaveLength(1);
    expect(screen.getByText("I can book you in for Tuesday at").parentElement?.textContent).toContain("detail.transcript.interrupted");
  });

  it("writes a tab to the URL and drops the query for the default one", async () => {
    window.history.replaceState({}, "", "/calls/call-1");
    renderCall({ detail: true });
    await userEvent.click(await screen.findByRole("tab", { name: "detail.tabs.recording" }));
    await waitFor(() => expect(window.location.search).toBe("?tab=recording"));
    await userEvent.click(screen.getByRole("tab", { name: "detail.tabs.details" }));
    await waitFor(() => expect(window.location.search).toBe(""));
  });
});
