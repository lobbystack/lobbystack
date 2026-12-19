// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OnboardingReadingSurface } from "./onboarding-reading-surface";

const { replace, router } = vi.hoisted(() => { const replace = vi.fn(); return { replace, router: { replace, prefetch: vi.fn() } }; });
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("./onboarding-import-wait", async (importOriginal) => ({ ...await importOriginal<typeof import("./onboarding-import-wait")>(), ImportWaitSlides: ({ status }: { status?: React.ReactNode }) => <div><p>slides</p>{status}</div> }));

const websiteUrl = "https://example.com/";
const running = { status: "crawling", websiteUrl, importedCount: 1, indexedCount: 0 };
const done = { status: "completed", websiteUrl, importedCount: 4, indexedCount: 4 };

function setup(documents: () => unknown[], documentId?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["businesses"], { businesses: [{ businessId: "business", active: true, websiteUrl }] });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ documents: documents() })));
  render(<QueryClientProvider client={client}><OnboardingReadingSurface documentId={documentId} /></QueryClientProvider>);
}

beforeEach(() => replace.mockReset());
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("the wait after the website step", () => {
  it("goes straight on with no import running", async () => {
    setup(() => []);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/onboarding/attribution"));
    expect(screen.queryByText("slides")).toBeNull();
  });

  it("shows while the import runs, with no way to skip it", async () => {
    setup(() => [{ id: "document", websiteImport: running }]);
    await screen.findByText("slides");
    expect(screen.getByText("reading.status")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });

  it("names the site without a count until the first page is in, then fills the bar as pages come in", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let answer: unknown[] = [{ id: "document", websiteImport: { ...running, importedCount: 0, expectedCount: 10 } }];
    setup(() => answer, "document");
    await screen.findByText("reading.starting");
    expect(screen.queryByText("reading.status")).toBeNull();
    const bar = () => (document.querySelector("[aria-hidden='true'] > div") as HTMLElement).style.width;
    expect(bar()).toBe("10%");
    answer = [{ id: "document", websiteImport: { ...running, importedCount: 4, expectedCount: 10 } }];
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await screen.findByText("reading.status");
    expect(bar()).toBe("30%");
    answer = [{ id: "document", websiteImport: { ...running, importedCount: 10, expectedCount: 10 } }];
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await waitFor(() => expect(bar()).toBe("60%"));
    expect(replace).not.toHaveBeenCalled();
  });

  it("moves on when the submitted import fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let answer: unknown[] = [{ id: "document", websiteImport: running }];
    setup(() => answer, "document");
    await screen.findByText("reading.status");
    answer = [{ id: "document", websiteImport: { ...running, status: "failed" } }];
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/onboarding/attribution"));
  });

  it("says the read stopped when it stalls, and Try again starts it again without leaving", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let answer: unknown[] = [{ id: "document", websiteImport: running }];
    setup(() => answer, "document");
    await screen.findByText("reading.status");
    answer = [{ id: "document", websiteImport: { ...running, status: "queued", stalled: true } }];
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await screen.findByText("reading.stalled");
    expect(replace).not.toHaveBeenCalled();
    const fetchMock = vi.mocked(fetch);
    answer = [{ id: "document", websiteImport: { ...running, status: "queued", stalled: false } }];
    await act(async () => { screen.getByRole("button", { name: "reading.tryAgain" }).click(); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/knowledge/document?businessId=business", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ action: "retry" }) })));
    await screen.findByText("reading.status");
    expect(replace).not.toHaveBeenCalled();
  });

  it("still moves on at the limit while a stalled read waits", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setup(() => [{ id: "document", websiteImport: { ...running, stalled: true } }], "document");
    await screen.findByText("reading.stalled");
    await act(() => vi.advanceTimersByTimeAsync(90_000));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/onboarding/attribution"));
  });

  it("moves on when the knowledge check fails", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(["businesses"], { businesses: [{ businessId: "business", active: true, websiteUrl }] });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "down" }, { status: 500 })));
    render(<QueryClientProvider client={client}><OnboardingReadingSurface documentId="document" /></QueryClientProvider>);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/onboarding/attribution"));
  });

  it("moves on by itself at the limit", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setup(() => [{ id: "document", websiteImport: running }]);
    await screen.findByText("slides");
    await act(() => vi.advanceTimersByTimeAsync(90_000));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/onboarding/attribution"));
  });

  it("waits at once for a just-submitted website, then follows its import", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let answer: unknown[] = [];
    setup(() => answer, "document");
    // The slides show before the first knowledge read answers.
    await screen.findByText("slides");
    expect(replace).not.toHaveBeenCalled();
    // The import is not there yet: keep waiting and look again.
    answer = [{ id: "document", websiteImport: running }];
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await waitFor(() => expect(replace).not.toHaveBeenCalled());
    expect(screen.getByText("slides")).toBeTruthy();
    // It finishes: move on.
    answer = [{ id: "document", websiteImport: done }];
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/onboarding/attribution"));
  });

  it("moves on at once when the submitted import already finished", async () => {
    setup(() => [{ id: "document", websiteImport: done }], "document");
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/onboarding/attribution"));
    expect(screen.queryByText("slides")).toBeNull();
  });

  it("holds a submitted website to the limit when its import never appears", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setup(() => [], "document");
    await screen.findByText("slides");
    await act(() => vi.advanceTimersByTimeAsync(90_000));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/onboarding/attribution"));
  });
});
