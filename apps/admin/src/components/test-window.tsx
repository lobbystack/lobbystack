"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { useChat } from "@ai-sdk/react";
import { useQuery } from "@tanstack/react-query";
import { DefaultChatTransport, type UIMessage } from "ai";
import { ArrowUp } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useTelemetry } from "@/components/product-analytics";
import { useTheme } from "@/components/theme-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldError } from "@/components/ui/field";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { TestCallOrbSkeleton } from "@/components/loading-skeletons";
import { Skeleton } from "@/components/ui/skeleton";
import { useUpgradePlanDialogOpener } from "@/components/upgrade-plan-dialog-context";
import { useBrowserCalls } from "@/hooks/use-browser-calls";
import { AuraVoiceDemo, type UpgradeReason } from "@/components/web-voice/AuraVoiceDemo";
import { formatPhoneNumberDisplay } from "@/lib/phone";
import { requestJson } from "@/lib/request-json";
import { announceTestChatReplied, finishTestCall, registerTestWindow, setTestCallActive, type TestWindowOptions } from "@/lib/test-window";
import { cn } from "@/lib/utils";
import { renderSafeMarkdown } from "@/lib/widget-markdown";
import { DASHBOARD_TEST_CALL_WIDGET_ID, TEST_CHAT_MAX_MESSAGES } from "@lobbystack/shared";
import type { TelemetryEventName, TelemetryProperties } from "@lobbystack/telemetry";
import { LIVE_WEB_CALL_ENDPOINT } from "@lobbystack/web-voice";
import { useBusinessCan } from "./business-capabilities-provider";

type TestWindowAgent = { agentId: string; agentName: string; businessName: string; phoneNumber: string | null };

type WebVoiceControls = {
  forceEndCall: () => Promise<void>;
  startCall: () => Promise<void>;
};

function useTestWindowAgent(businessId: string, agentId: string | undefined) {
  return useQuery({
    queryKey: ["test-window", businessId, agentId ?? "default"],
    queryFn: () => requestJson<TestWindowAgent>(`/api/agent/test-window?businessId=${encodeURIComponent(businessId)}${agentId ? `&agentId=${encodeURIComponent(agentId)}` : ""}`),
  });
}

function messageText(message: UIMessage): string {
  return message.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
}

export type TestChatSurface = "onboarding_meet" | "dashboard";

/** The chat with the agent. `children` scroll above the messages, and the box stays at the bottom. The browser alone holds the chat. */
function TestChat({
  agentId,
  businessId,
  children,
  surface,
  inputRef,
  onMessageSent,
  starterPrompts,
  chatHeroTitle,
  chatHeroMode = false,
}: {
  agentId: string | undefined;
  businessId: string;
  children: ReactNode;
  surface: TestChatSurface;
  inputRef?: RefObject<HTMLInputElement | null>;
  onMessageSent?: (() => void) | undefined;
  starterPrompts?: readonly string[] | undefined;
  chatHeroTitle?: string | undefined;
  chatHeroMode?: boolean;
}) {
  const { t } = useTranslation("common");
  const telemetry = useTelemetry();
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [transport] = useState(() => new DefaultChatTransport({
    api: `/api/agent/test-chat?businessId=${encodeURIComponent(businessId)}`,
    prepareSendMessagesRequest: ({ messages }) => ({
      body: {
        ...(agentId ? { agentId } : {}),
        messages: messages.flatMap((message) => {
          const content = messageText(message).trim();
          return content && message.role !== "system" ? [{ role: message.role, content }] : [];
        }).slice(-TEST_CHAT_MAX_MESSAGES),
      },
    }),
  }));
  const { error, messages, sendMessage, status } = useChat({ transport, onFinish: ({ message }) => { if (messageText(message).trim()) announceTestChatReplied(); } });
  const busy = status === "submitted" || status === "streaming";
  const lastMessage = messages.at(-1);
  // From send until the first words of the reply arrive.
  const typing = busy && !(lastMessage?.role === "assistant" && messageText(lastMessage).trim());
  // A reply can come back empty when the model runs out of room before it writes.
  const failed = Boolean(error) || (status === "ready" && lastMessage?.role === "assistant" && !messageText(lastMessage).trim());

  useEffect(() => {
    const list = scrollRef.current;
    if (list && messages.length) list.scrollTop = list.scrollHeight;
  }, [messages]);

  const submitMessage = (raw: string) => {
    const text = raw.trim();
    if (!text || busy) return;
    setDraft("");
    telemetry.track("web.chat.test_message_sent", { businessId, surface });
    onMessageSent?.();
    void sendMessage({ text });
  };

  const send = (event: FormEvent) => {
    event.preventDefault();
    submitMessage(draft);
  };

  const hasStarterPrompts = Boolean(starterPrompts && starterPrompts.length > 0);
  const showHeroPrompts = !messages.length && chatHeroMode && hasStarterPrompts;
  const showInlinePrompts = !messages.length && !chatHeroMode && hasStarterPrompts;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div className="flex min-h-0 flex-1 flex-col items-center gap-4 overflow-y-auto" ref={scrollRef}>
        {/* Auto margins centre the call or chat hero until a chat needs the room, and still scroll when it overflows. */}
        <div className={cn("flex w-full shrink-0 flex-col items-center gap-4", !messages.length && "my-auto")}>
          {children}
          {showHeroPrompts ? (
            <div className="flex w-full max-w-sm flex-col items-center gap-3 text-center">
              {chatHeroTitle ? <p className="type-title text-foreground">{chatHeroTitle}</p> : null}
              <div className="flex flex-wrap justify-center gap-2">
                {starterPrompts!.map((prompt) => (
                  <Button disabled={busy} key={prompt} onClick={() => submitMessage(prompt)} size="sm" type="button" variant="outline">
                    {prompt}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
        {messages.length ? (
          <div className="flex w-full flex-col gap-2">
            {messages.map((message) => {
              const text = messageText(message);
              if (!text) return null;
              return message.role === "user"
                ? <p className="ml-auto max-w-[85%] rounded-xl bg-primary px-3 py-2 type-body wrap-break-word whitespace-pre-wrap text-primary-foreground" key={message.id}>{text}</p>
                : <div className="mr-auto max-w-[85%] rounded-xl bg-muted px-3 py-2 type-body wrap-break-word [&_a]:underline [&_a]:underline-offset-2" dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(text) }} key={message.id} />;
            })}
          </div>
        ) : null}
        {typing ? (
          <div aria-label={t("testWindow.typing")} className="mr-auto flex h-9 shrink-0 items-center gap-1 rounded-xl bg-muted px-3.5" role="status">
            {[0, 150, 300].map((delay) => <span aria-hidden className="size-1.5 animate-bounce rounded-full bg-muted-foreground motion-reduce:animate-pulse" key={delay} style={{ animationDelay: `${delay}ms` }} />)}
          </div>
        ) : null}
        {failed ? <FieldError className="w-full">{t("testWindow.sendFailed")}</FieldError> : null}
      </div>
      {showInlinePrompts ? (
        <div className="flex shrink-0 flex-wrap justify-center gap-2">
          {starterPrompts!.map((prompt) => (
            <Button disabled={busy} key={prompt} onClick={() => submitMessage(prompt)} size="xs" type="button" variant="outline">
              {prompt}
            </Button>
          ))}
        </div>
      ) : null}
      <form className="shrink-0" onSubmit={send}>
        <InputGroup>
          <InputGroupInput aria-label={t("testWindow.message")} autoComplete="off" maxLength={4_000} onChange={(event) => setDraft(event.target.value)} placeholder={t("testWindow.message")} ref={inputRef} value={draft} />
          <InputGroupAddon align="inline-end">
            <InputGroupButton aria-label={t("testWindow.send")} disabled={busy || !draft.trim()} size="icon-sm" type="submit" variant="default"><ArrowUp /></InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
      </form>
    </div>
  );
}

type TestPanelProps = {
  agentId?: string | undefined;
  businessId: string;
  businessSlug: string;
  /** Where this panel is mounted, sent on test chat telemetry. */
  surface?: TestChatSurface;
  /** Visual emphasis for the voice call start button. */
  startButtonEmphasis?: "default" | "primary";
  /** Optional custom label for the voice call start button. */
  startButtonLabel?: string | undefined;
  /** Clickable starter prompts shown before the first chat message. */
  starterPrompts?: readonly string[] | undefined;
  /** Heading shown above starter prompts when browser calls are unavailable. */
  chatHeroTitle?: string | undefined;
  /** Hears when the operator connects or finishes a voice test call, or sends a test chat message. */
  onTestInteraction?: (() => void) | undefined;
  /** Hears when a call finishes, after the window has announced it. */
  onCallEnded?: () => void;
  onRegisterControls?: (controls: WebVoiceControls) => void;
  onUpgrade?: (() => void) | undefined;
  /** Which refusals offer `onUpgrade`. Both, unless set. */
  upgradeOn?: readonly UpgradeReason[] | undefined;
};

/**
 * The call, the agent's number and the chat. The window shows it, and Meet
 * your agent embeds it. Where this browser can't call, only the chat shows.
 */
export function TestPanel({
  agentId,
  businessId,
  businessSlug,
  surface = "dashboard",
  startButtonEmphasis = "default",
  startButtonLabel,
  starterPrompts,
  chatHeroTitle,
  onTestInteraction,
  onCallEnded,
  onRegisterControls,
  onUpgrade,
  upgradeOn,
}: TestPanelProps) {
  const { t } = useTranslation("common");
  const telemetry = useTelemetry();
  const { resolvedTheme } = useTheme();
  const phoneNumber = useTestWindowAgent(businessId, agentId).data?.phoneNumber;
  const browserCalls = useBrowserCalls(businessId);
  const chatInputRef = useRef<HTMLInputElement | null>(null);

  const focusChatInput = useCallback(() => {
    const input = chatInputRef.current;
    if (!input) return;
    input.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    input.focus();
  }, []);

  const handleVoiceEvent = useCallback((eventName: TelemetryEventName, properties?: Record<string, unknown>) => {
    if (eventName === "web.voice.test_call_started") setTestCallActive(true);
    if (eventName === "web.voice.test_call_connected") onTestInteraction?.();
    // Audio the browser refused to play is reported while the call goes on.
    if (eventName === "web.voice.test_call_error" && properties?.reason !== "audio_blocked") setTestCallActive(false);
    telemetry.track(eventName, { businessId, ...properties } as TelemetryProperties);
  }, [businessId, onTestInteraction, telemetry]);
  const handleCallEnded = useCallback(() => {
    finishTestCall();
    onTestInteraction?.();
    onCallEnded?.();
  }, [onCallEnded, onTestInteraction]);

  // The flag lives in a module, so it outlives this panel: leaving mid-call
  // must not keep every other surface waiting on a call that no longer exists.
  useEffect(() => () => setTestCallActive(false), []);

  return (
    <TestChat
      agentId={agentId}
      businessId={businessId}
      chatHeroMode={browserCalls === false}
      chatHeroTitle={chatHeroTitle}
      inputRef={chatInputRef}
      onMessageSent={onTestInteraction}
      starterPrompts={starterPrompts}
      surface={surface}
    >
      {browserCalls === undefined ? (
        <TestCallOrbSkeleton primary={startButtonEmphasis === "primary"} startLabel={startButtonLabel ?? t("testCall.start")} />
      ) : browserCalls ? <AuraVoiceDemo
        auraTone={resolvedTheme === "dark" ? "dark" : "light"}
        businessSlug={businessSlug}
        // The orb's square leaves room above for the aura; pull it up so the
        // aura, the button and the number sit centred as one group.
        className="-mt-10 max-w-80 shrink-0"
        // The operator's login authorizes the call; the ID picks the workspace.
        endpoint={`${LIVE_WEB_CALL_ENDPOINT}?businessId=${encodeURIComponent(businessId)}`}
        {...(agentId ? { getStartPayload: async () => ({ agentId }) } : {})}
        onCallEnded={handleCallEnded}
        onEvent={handleVoiceEvent}
        onFallbackToChat={focusChatInput}
        {...(onRegisterControls ? { onRegisterControls } : {})}
        {...(onUpgrade ? { onUpgrade } : {})}
        startButtonEmphasis={startButtonEmphasis}
        {...(startButtonLabel ? { startButtonLabel } : {})}
        {...(upgradeOn ? { upgradeOn } : {})}
        widgetId={DASHBOARD_TEST_CALL_WIDGET_ID}
      /> : null}
      {phoneNumber ? (
        <p className="mt-4 flex shrink-0 flex-col items-center gap-1">
          <span className="type-body-muted">{t("testWindow.orCall")}</span>
          <a className="type-heading-xs tabular-nums text-foreground underline-offset-4 hover:underline" href={`tel:${phoneNumber}`}>{formatPhoneNumberDisplay(phoneNumber)}</a>
        </p>
      ) : null}
    </TestChat>
  );
}

function TestWindowBody({ agentId, businessId, ...panel }: TestPanelProps) {
  const { t } = useTranslation("common");
  const agent = useTestWindowAgent(businessId, agentId);
  return (
    <>
      <DialogHeader className="gap-1 pr-8">
        <DialogTitle className="truncate">{agent.isPending ? <Skeleton className="h-5 w-32" /> : agent.data?.agentName ?? t("testCall.trigger")}</DialogTitle>
        <DialogDescription className="truncate" render={<div />}>{agent.isPending ? <Skeleton className="h-5 w-40" /> : agent.data?.businessName}</DialogDescription>
      </DialogHeader>
      <TestPanel agentId={agentId} businessId={businessId} {...panel} />
    </>
  );
}

type TestWindowProps = {
  businessId?: string;
  businessSlug?: string;
  className?: string;
  /** Without it the window has no button of its own, and Home, the agent's header and the phone header open it. */
  trigger?: boolean;
};

/** The window for testing an agent, which the dashboard mounts once. Anything else opens it with openTestWindow. */
export function TestWindow({ businessId, businessSlug, className, trigger = true }: TestWindowProps) {
  const { t } = useTranslation("common");
  const [opened, setOpened] = useState<TestWindowOptions | null>(null);
  const voiceControlsRef = useRef<WebVoiceControls | null>(null);
  // Only a business with billing gets an upgrade offer.
  const openUpgradePlanDialog = useUpgradePlanDialogOpener();
  const can = useBusinessCan();
  const billing = useQuery({ queryKey: ["billing", businessId], enabled: Boolean(businessId) && can("billing"), queryFn: () => requestJson<{ effectivePlan: string }>(`/api/billing?businessId=${encodeURIComponent(businessId!)}`) });

  useEffect(() => {
    if (!businessSlug) return;
    return registerTestWindow(setOpened);
  }, [businessSlug]);

  const plan = billing.data?.effectivePlan;
  const upgradeOn: readonly UpgradeReason[] | undefined = plan === "free_cloud" ? ["voiceLimitReached", "callsAtLimit"] : plan === "starter" ? ["callsAtLimit"] : undefined;

  const close = () => {
    void voiceControlsRef.current?.forceEndCall();
    finishTestCall();
    setOpened(null);
  };

  if (!businessId || !businessSlug) return null;

  return (
    <div className={cn("hidden items-center md:flex", className)}>
      {trigger ? (
        <Button aria-label={t("testCall.trigger")} onClick={() => setOpened({})} size="sm" type="button" variant="outline">
          <span className="text-sidebar-foreground">{t("testCall.trigger")}</span>
        </Button>
      ) : null}

      {/* A stray click beside the window must not hang up a call. */}
      <Dialog disablePointerDismissal onOpenChange={(open) => { if (!open) close(); }} open={opened !== null}>
        <DialogContent className="flex h-dvh max-h-dvh max-w-none flex-col gap-4 rounded-none p-4 sm:h-auto sm:max-h-[calc(100dvh-2rem)] sm:max-w-md sm:rounded-3xl sm:p-6">
          {opened ? (
            <TestWindowBody
              agentId={opened.agentId}
              businessId={businessId}
              businessSlug={businessSlug}
              onRegisterControls={(controls) => { voiceControlsRef.current = controls; }}
              // A paid plan at its spending cap raises the cap instead, so only Free gets plans for used-up minutes. Starter's calls at once lift with Pro.
              onUpgrade={openUpgradePlanDialog && upgradeOn ? () => { close(); openUpgradePlanDialog(); } : undefined}
              upgradeOn={upgradeOn}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
