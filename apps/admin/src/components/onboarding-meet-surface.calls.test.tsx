// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createRecordedBrowserTelemetry } from "@/lib/telemetry-testing";
import { OnboardingMeetSurface } from "./onboarding-meet-surface";

// Meet your agent with its real test panel, for a browser that can't call.

const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }));
const telemetryRef = vi.hoisted(() => ({ current: null as ReturnType<typeof createRecordedBrowserTelemetry> | null }));
vi.mock("@/components/product-analytics", () => ({ useTelemetry: () => telemetryRef.current!.telemetry }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }) }));
vi.mock("@/components/theme-provider", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));
vi.mock("@/components/web-voice/AuraVoiceDemo", () => ({ AuraVoiceDemo: () => <div data-testid="aura-voice-demo" /> }));
vi.mock("@/components/live-upgrade-plan-provider", () => ({ LiveUpgradePlanProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("@/components/upgrade-plan-dialog-context", () => ({ useUpgradePlanDialogOpener: () => vi.fn() }));

function replying(text: string): Response {
  const chunks = [{ type: "start", messageId: "reply" }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: text }, { type: "text-end", id: "t" }, { type: "finish" }];
  return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" } });
}

beforeEach(() => {
  telemetryRef.current = createRecordedBrowserTelemetry();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["businesses"], { businesses: [{ businessId: "business", slug: "acme", active: true, onboardingStage: "meet", partnerAccessLevel: null }] });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("/api/voice/live/availability")) return Response.json({ available: false });
    if (url.startsWith("/api/agent/test-window")) return Response.json({ agentId: "agent-1", agentName: "Agent", businessName: "Acme", phoneNumber: null });
    if (url.startsWith("/api/agent/test-chat")) return replying("We offer dental cleanings.");
    if (url === "/api/agent") return Response.json({ business: { defaultLocale: "en" }, profile: { name: "Agent", greeting: "Hello", voice: "marin" } });
    if (url.startsWith("/api/knowledge")) return Response.json({ documents: [] });
    if (url.startsWith("/api/onboarding/stage")) return Response.json({ ok: true, stage: "complete" });
    return Response.json({ ok: true });
  }));
  render(<QueryClientProvider client={client}><OnboardingMeetSurface /></QueryClientProvider>);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it("presents test chat as hero, hides voice picker, tracks starter prompt send, and promotes Choose a plan", async () => {
  expect(await screen.findByRole("textbox", { name: "testWindow.message" })).toBeTruthy();
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url) === "/api/voice/live/availability?businessId=business")).toBe(true));
  await waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  expect(screen.queryByTestId("aura-voice-demo")).toBeNull();
  expect(screen.queryByRole("button", { name: "fields.voice.label" })).toBeNull();
  expect(screen.getByText("meet.chatTitle")).toBeTruthy();
  const starterChip = screen.getByRole("button", { name: "meet.prompts.services" });
  expect(starterChip).toBeTruthy();

  const choosePlan = await screen.findByRole("button", { name: "meet.choosePlan" });
  expect(choosePlan.className).not.toContain("bg-primary");

  telemetryRef.current!.expectEvent("web.onboarding.meet_viewed", {
    businessId: "business",
    browserCallsAvailable: false,
    hasWebsite: false,
  });

  await userEvent.click(starterChip);
  expect(await screen.findByText("We offer dental cleanings.")).toBeTruthy();
  telemetryRef.current!.expectEvent("web.chat.test_message_sent", {
    businessId: "business",
    surface: "onboarding_meet",
  });
  expect(screen.getByRole("button", { name: "meet.choosePlan" }).className).toContain("bg-primary");

  await userEvent.click(screen.getByRole("button", { name: "meet.choosePlan" }));
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/"));
});
