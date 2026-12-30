// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRecordedBrowserTelemetry } from "@/lib/telemetry-testing";
import { OnboardingLanguageSurface } from "./onboarding-language-surface";

const replace = vi.hoisted(() => vi.fn());
const telemetryRef = vi.hoisted(() => ({ current: null as ReturnType<typeof createRecordedBrowserTelemetry> | null }));
vi.mock("@/components/product-analytics", () => ({ useTelemetry: () => telemetryRef.current!.telemetry }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace, prefetch: vi.fn() }) }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

beforeEach(() => { replace.mockReset(); telemetryRef.current = createRecordedBrowserTelemetry(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("the language question", () => {
  it("saves the business's language and goes on to attribution", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(["businesses"], { businesses: [{ businessId: "business", active: true, defaultLocale: "fr" }] });
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    render(<QueryClientProvider client={client}><OnboardingLanguageSurface /></QueryClientProvider>);

    expect(screen.getByRole("combobox").textContent).toContain("common:callerLanguage.fr");
    expect(screen.getByRole("combobox").querySelector("[data-flag='FR']")).not.toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "language.continue" }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/onboarding/attribution"));

    const save = fetchMock.mock.calls.find(([url]) => url === "/api/agent");
    expect(JSON.parse(String(save?.[1]?.body))).toEqual({ locale: "fr" });
    expect(fetchMock.mock.calls.some(([url]) => url.startsWith("/api/knowledge/snippets"))).toBe(false);
    const stage = fetchMock.mock.calls.find(([url]) => url.startsWith("/api/onboarding/stage?"));
    expect(JSON.parse(String(stage?.[1]?.body))).toEqual({ to: "attribution" });
    telemetryRef.current!.expectEvent("web.onboarding.language_submitted", { businessId: "business", locale: "fr" });
  });

  it("saves the optional business overview as a knowledge snippet when provided", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(["businesses"], { businesses: [{ businessId: "business", active: true, defaultLocale: "en" }] });
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    render(<QueryClientProvider client={client}><OnboardingLanguageSurface /></QueryClientProvider>);

    await userEvent.type(screen.getByLabelText("language.aboutLabel"), "Family dentist open weekdays 9 to 5.");
    await userEvent.click(screen.getByRole("button", { name: "language.continue" }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/onboarding/attribution"));

    const snippet = fetchMock.mock.calls.find(([url]) => url === "/api/knowledge/snippets?businessId=business");
    expect(snippet?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(snippet?.[1]?.body))).toEqual({
      title: "language.aboutTitle",
      content: "Family dentist open weekdays 9 to 5.",
    });
  });
});
