// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRecordedBrowserTelemetry } from "@/lib/telemetry-testing";
import { PronunciationsSection } from "./pronunciations-section";

const telemetryRef = vi.hoisted(() => ({ current: null as ReturnType<typeof createRecordedBrowserTelemetry> | null }));
vi.mock("@/components/product-analytics", () => ({ useTelemetry: () => telemetryRef.current!.telemetry }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en" }, t: (key: string, options?: { word?: string }) => options?.word ? `${key}:${options.word}` : key }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

type Entry = { word: string; sayAs: string };

let saved: Entry[] = [];
let puts: Entry[][] = [];
let refuse: Record<string, unknown> | null = null;

beforeEach(() => {
  telemetryRef.current = createRecordedBrowserTelemetry();
  saved = [];
  puts = [];
  refuse = null;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { pronunciations: Entry[] };
      puts.push(body.pronunciations);
      if (refuse) return Response.json(refuse, { status: 400 });
      saved = body.pronunciations;
    }
    return Response.json({ pronunciations: saved });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

function renderSection(canManage = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><PronunciationsSection businessId="business" canManage={canManage} /></QueryClientProvider>);
}

async function fillDialog(word: string, sayAs: string) {
  const dialog = await screen.findByRole("dialog");
  const [wordInput, sayAsInput] = within(dialog).getAllByRole("textbox");
  await userEvent.clear(wordInput!);
  if (word) await userEvent.type(wordInput!, word);
  await userEvent.clear(sayAsInput!);
  if (sayAs) await userEvent.type(sayAsInput!, sayAs);
  await userEvent.click(within(dialog).getByRole("button", { name: "pronunciations.save" }));
  return dialog;
}

describe("pronunciations", () => {
  it("waits busy with its title and add button in place", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    renderSection();
    const section = screen.getByRole("region", { name: "pronunciations.title" });
    expect(section.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("heading", { name: "pronunciations.title" })).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("adds, edits and deletes a word, saving the whole list each time", async () => {
    renderSection();
    expect(await screen.findByText("pronunciations.empty")).toBeTruthy();
    expect(screen.getByRole("region", { name: "pronunciations.title" }).getAttribute("aria-busy")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "pronunciations.add" }));
    await fillDialog(" Nguyen ", "win");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(puts.at(-1)).toEqual([{ word: "Nguyen", sayAs: "win" }]);
    expect(screen.getByText("Nguyen")).toBeTruthy();
    expect(screen.getByText("win")).toBeTruthy();
    expect(telemetryRef.current!.events).toContainEqual(expect.objectContaining({ name: "web.agent.settings_saved", properties: expect.objectContaining({ setting: "pronunciations" }) }));

    await userEvent.click(screen.getByRole("button", { name: "pronunciations.add" }));
    await fillDialog("Xiaomi", "SHOW-mee");
    await waitFor(() => expect(screen.getByText("Xiaomi")).toBeTruthy());

    await userEvent.click(screen.getByRole("button", { name: "pronunciations.edit:Nguyen" }));
    await fillDialog("Nguyen", "nwen");
    await waitFor(() => expect(screen.getByText("nwen")).toBeTruthy());
    expect(puts.at(-1)).toEqual([{ word: "Nguyen", sayAs: "nwen" }, { word: "Xiaomi", sayAs: "SHOW-mee" }]);

    await userEvent.click(screen.getByRole("button", { name: "pronunciations.delete:Nguyen" }));
    await waitFor(() => expect(screen.queryByText("Nguyen")).toBeNull());
    expect(puts.at(-1)).toEqual([{ word: "Xiaomi", sayAs: "SHOW-mee" }]);
  });

  it("says what's wrong on the field without sending a list it can't save", async () => {
    saved = [{ word: "Xiaomi", sayAs: "SHOW-mee" }];
    renderSection();
    await userEvent.click(await screen.findByRole("button", { name: "pronunciations.add" }));
    let dialog = await fillDialog("", "x");
    expect(within(dialog).getByText("pronunciations.wordRequired")).toBeTruthy();
    dialog = await fillDialog("xiaomi", "x");
    expect(within(dialog).getByText("pronunciations.duplicate")).toBeTruthy();
    dialog = await fillDialog("Leigh", " ");
    expect(within(dialog).getByText("pronunciations.sayAsRequired")).toBeTruthy();
    expect(puts).toEqual([]);
  });

  it("says the list is full when the server refuses one more", async () => {
    refuse = { error: "The list can't take more words.", code: "invalid_pronunciations", problem: "too_many", index: 50, field: null };
    renderSection();
    await userEvent.click(await screen.findByRole("button", { name: "pronunciations.add" }));
    const dialog = await fillDialog("Leigh", "lee");
    expect(await within(dialog).findByText("pronunciations.full")).toBeTruthy();
  });

  it("shows the list without edit buttons to someone who can't change it", async () => {
    saved = [{ word: "Xiaomi", sayAs: "SHOW-mee" }];
    renderSection(false);
    expect(await screen.findByText("Xiaomi")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
