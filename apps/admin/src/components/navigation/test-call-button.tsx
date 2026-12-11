"use client";

import { MessageSquare, Phone } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useBusinessCan } from "@/components/business-capabilities-provider";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useActiveBusiness } from "@/hooks/use-active-business";
import { useBrowserCalls } from "@/hooks/use-browser-calls";
import { openTestWindow, useTestWindowReady } from "@/lib/test-window";

/**
 * Opens the one test window the shell keeps mounted, for an agent or, without
 * one, the default agent. The shell mounts the window for people who can set
 * agents up; until it's there, a placeholder holds the button's place. On
 * phones too it sits in the page header, beside the title. Where this browser
 * can't call, the window holds only the chat, and the button says so.
 */
export function TestCallButton({ agentId, variant = "outline" }: { agentId?: string; variant?: "default" | "outline" }) {
  const { t } = useTranslation("common");
  const ready = useTestWindowReady();
  const can = useBusinessCan();
  const { business, businesses } = useActiveBusiness();
  const browserCalls = useBrowserCalls(can("setup") ? business?.businessId : undefined);
  if (!can("setup")) return null;
  if (!ready || browserCalls === undefined) {
    if (!business && !businesses.isLoading) return null;
    return (
      <Skeleton aria-hidden="true" className="inline-flex h-10 shrink-0 items-center gap-2 rounded-full px-5 type-button whitespace-nowrap">
        <span className="invisible size-4 shrink-0" />
        <span className="invisible">{t("testCall.trigger")}</span>
      </Skeleton>
    );
  }
  return (
    <Button onClick={() => openTestWindow(agentId ? { agentId } : {})} type="button" variant={variant}>
      {browserCalls ? <Phone data-icon="inline-start" /> : <MessageSquare data-icon="inline-start" />}
      {t(browserCalls ? "testCall.trigger" : "testCall.chatTrigger")}
    </Button>
  );
}
