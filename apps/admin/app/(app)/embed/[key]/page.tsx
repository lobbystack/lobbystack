import { normalizeInterfaceLocale, WIDGET_COLOR_PATTERN } from "@lobbystack/shared";

import { WidgetChatClient } from "@/components/widget/widget-chat-client";

// The root layout negotiates the request locale; widget keys are runtime data.
export const dynamic = "force-dynamic";

type SearchParams = { color?: string | string[]; locale?: string | string[] };

export default async function WidgetEmbedPage({ params, searchParams }: { params: Promise<{ key: string }>; searchParams: Promise<SearchParams> }) {
  const { key } = await params;
  if (!key) return null;
  // The loader passes the bubble's color, so the chat is drawn in it before its settings load,
  // and the language it chose: the one saved for the key, else the host page's, else the business's.
  const { color, locale } = await searchParams;
  const initialColor = typeof color === "string" && WIDGET_COLOR_PATTERN.test(color) ? color : undefined;
  const initialLocale = typeof locale === "string" ? normalizeInterfaceLocale(locale) ?? undefined : undefined;
  return <WidgetChatClient widgetKey={decodeURIComponent(key)} initialColor={initialColor} initialLocale={initialLocale} />;
}
