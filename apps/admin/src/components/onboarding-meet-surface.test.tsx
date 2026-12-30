// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRecordedBrowserTelemetry } from "@/lib/telemetry-testing";
import { OnboardingMeetSurface } from "./onboarding-meet-surface";

const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }));
const telemetryRef = vi.hoisted(() => ({ current: null as ReturnType<typeof createRecordedBrowserTelemetry> | null }));
const testPanelProps = vi.hoisted(() => ({
  current: null as null | {
    businessId: string;
    surface?: string;
    startButtonEmphasis?: string;
    startButtonLabel?: string;
    starterPrompts?: readonly string[];
    chatHeroTitle?: string;
    onCallEnded?: () => void;
    onTestInteraction?: () => void;
  },
}));
vi.mock("@/components/product-analytics", () => ({ useTelemetry: () => telemetryRef.current!.telemetry }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }) }));
vi.mock("@/components/test-window", () => ({
  TestPanel: (props: NonNullable<typeof testPanelProps.current>) => {
    testPanelProps.current = props;
    return <p>test panel for {props.businessId}</p>;
  },
}));
vi.mock("@/components/live-upgrade-plan-provider", () => ({ LiveUpgradePlanProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("@/components/upgrade-plan-dialog-context", () => ({
  useUpgradePlanDialogOpener: () => vi.fn(),
}));

type SetupOptions = {
  business?: Record<string, unknown>;
  nextStage?: string;
  browserCallsAvailable?: boolean;
  documents?: Array<Record<string, unknown>>;
};

function setup({ business = {}, nextStage = "complete", browserCallsAvailable = true, documents = [] }: SetupOptions = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["businesses"], { businesses: [{ businessId: "business", slug: "acme", active: true, onboardingStage: "meet", partnerAccessLevel: null, ...business }] });
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.startsWith("/api/voice/live/availability")) return Response.json({ available: browserCallsAvailable });
    if (url === "/api/agent") return Response.json({ business: { defaultLocale: "fr" }, profile: { name: "Agent par défaut", greeting: "Bonjour", voice: "marin" } });
    if (url.startsWith("/api/knowledge")) return Response.json({ documents });
    if (url.startsWith("/api/onboarding/stage")) return Response.json({ ok: true, stage: nextStage });
    return Response.json({ ok: true });
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<QueryClientProvider client={client}><OnboardingMeetSurface /></QueryClientProvider>);
  return fetchMock;
}

beforeEach(() => {
  router.replace.mockReset();
  testPanelProps.current = null;
  telemetryRef.current = createRecordedBrowserTelemetry();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Meet your agent", () => {
  it("shows the panel beside the agent's settings and tracks meet_viewed once", async () => {
    setup();
    expect(screen.getByText("test panel for business")).toBeTruthy();
    expect(((await screen.findByLabelText("meet.name")) as HTMLInputElement).value).toBe("Agent par défaut");
    expect((screen.getByLabelText("meet.greeting") as HTMLTextAreaElement).value).toBe("Bonjour");
    expect(screen.getByLabelText("meet.greeting").getAttribute("aria-describedby")).toBe("meet-greeting-notice");
    expect(screen.getByText("meet.greetingNotice").id).toBe("meet-greeting-notice");
    expect(screen.getByText("meet.customize")).toBeTruthy();
    expect(screen.getByRole("button", { name: "fields.voice.label" })).toBeTruthy();

    await waitFor(() => {
      telemetryRef.current!.expectEvent("web.onboarding.meet_viewed", {
        businessId: "business",
        browserCallsAvailable: true,
        hasWebsite: false,
      });
    });
    expect(telemetryRef.current!.events.filter((event) => event.name === "web.onboarding.meet_viewed")).toHaveLength(1);
    expect(testPanelProps.current).toMatchObject({
      surface: "onboarding_meet",
      startButtonEmphasis: "primary",
      startButtonLabel: "meet.startTestCall",
      chatHeroTitle: "meet.chatTitle",
      starterPrompts: ["meet.prompts.services", "meet.prompts.hours", "meet.prompts.booking"],
    });
  });

  it("reports hasWebsite true when a website document exists", async () => {
    setup({ documents: [{ id: "doc-1", sourceType: "website" }] });
    await waitFor(() => {
      telemetryRef.current!.expectEvent("web.onboarding.meet_viewed", {
        businessId: "business",
        browserCallsAvailable: true,
        hasWebsite: true,
      });
    });
  });

  it("demotes Choose a plan until the operator tests the agent, then promotes it", async () => {
    setup();
    await screen.findByLabelText("meet.name");
    const choosePlan = screen.getByRole("button", { name: "meet.choosePlan" });
    expect(choosePlan.className).toContain("border-input");
    expect(choosePlan.className).not.toContain("bg-primary");
    expect(testPanelProps.current?.startButtonEmphasis).toBe("primary");

    await waitFor(() => expect(testPanelProps.current?.onTestInteraction).toBeTypeOf("function"));
    fireEvent.blur(screen.getByLabelText("meet.name"));
    expect(choosePlan.className).not.toContain("bg-primary");

    const { act } = await import("@testing-library/react");
    act(() => {
      testPanelProps.current!.onTestInteraction!();
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "meet.choosePlan" }).className).toContain("bg-primary");
    });
    expect(testPanelProps.current?.startButtonEmphasis).toBe("default");
  });

  it("hides the voice selector when browser calls are unavailable", async () => {
    setup({ browserCallsAvailable: false });
    await screen.findByLabelText("meet.name");
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "fields.voice.label" })).toBeNull();
    });
    telemetryRef.current!.expectEvent("web.onboarding.meet_viewed", {
      businessId: "business",
      browserCallsAvailable: false,
      hasWebsite: false,
    });
  });

  it("saves a name as soon as the operator leaves the field", async () => {
    const fetchMock = setup();
    const name = await screen.findByLabelText("meet.name");
    fireEvent.change(name, { target: { value: "Maya" } });
    fireEvent.blur(name);
    await waitFor(() => {
      const save = fetchMock.mock.calls.find(([url, init]) => url === "/api/agent" && init?.method === "PATCH");
      expect(JSON.parse(String(save?.[1]?.body))).toEqual({ name: "Maya" });
    });
  });

  it("advances onboarding from its one button, saving what's still typed", async () => {
    const fetchMock = setup();
    fireEvent.change(await screen.findByLabelText("meet.greeting"), { target: { value: "Salut" } });
    await userEvent.click(screen.getByRole("button", { name: "meet.choosePlan" }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/"));

    const save = fetchMock.mock.calls.find(([url, init]) => url === "/api/agent" && init?.method === "PATCH");
    expect(JSON.parse(String(save?.[1]?.body))).toEqual({ greeting: "Salut" });
    const stage = fetchMock.mock.calls.find(([url]) => url.startsWith("/api/onboarding/stage?"));
    expect(JSON.parse(String(stage?.[1]?.body))).toEqual({ to: "complete" });
    telemetryRef.current!.expectEvent("web.onboarding.meet_completed", { businessId: "business" });
  });

  it("opens the plans screen when the server sends a direct business to choose_plan", async () => {
    setup({ nextStage: "choose_plan" });
    await screen.findByLabelText("meet.name");
    await userEvent.click(screen.getByRole("button", { name: "meet.choosePlan" }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/onboarding/plan"));
    expect(router.replace).not.toHaveBeenCalledWith("/");
  });
});
