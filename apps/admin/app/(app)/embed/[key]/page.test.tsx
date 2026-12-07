import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/widget/widget-chat-client", () => ({ WidgetChatClient: () => null }));

import WidgetEmbedPage from "./page";

async function chatProps(search: Record<string, string | string[]>) {
  const element = await WidgetEmbedPage({ params: Promise.resolve({ key: "wk_live_fixture" }), searchParams: Promise.resolve(search) });
  return element?.props as { widgetKey: string; initialColor?: string; initialLocale?: string };
}

describe("the website widget's chat page", () => {
  it("opens the chat in the language the loader passed", async () => {
    expect(await chatProps({ color: "#112233", locale: "fr" })).toEqual({ widgetKey: "wk_live_fixture", initialColor: "#112233", initialLocale: "fr" });
    expect((await chatProps({ locale: "fr-CA" })).initialLocale).toBe("fr");
    expect((await chatProps({ locale: "sr-Latn" })).initialLocale).toBe("sr");
  });

  it("leaves the language to the chat's settings when the loader passed one the chat doesn't offer", async () => {
    expect((await chatProps({ locale: "de-AT" })).initialLocale).toBeUndefined();
    expect((await chatProps({ locale: "xx" })).initialLocale).toBeUndefined();
    expect((await chatProps({ locale: ["fr", "es"] })).initialLocale).toBeUndefined();
    expect((await chatProps({})).initialLocale).toBeUndefined();
  });
});
