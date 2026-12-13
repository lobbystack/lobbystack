"use client";

import { useEffect, useState } from "react";
import { agentTones, normalizeAgentVoice, AGENT_TEXT_MAX_LENGTH, type AgentTone, type AgentVoice } from "@lobbystack/shared";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";

import { HiddenTextSkeleton } from "@/components/loading-skeletons";
import { useTelemetry } from "@/components/product-analytics";
import { settingRowClassName, TextSettingRow } from "@/components/text-setting-row";
import { Button } from "@/components/ui/button";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Surface } from "@/components/ui/surface";
import { VoiceDialog, voiceName, useVoicePreview, useVoiceDescription } from "@/components/voice-dialog";
import { useAgentSettingsQuery, useSaveAgent } from "@/hooks/use-agent-settings";

const AGENT_NAME_MAX_LENGTH = 80;

/** Each tone's label key. The saved value is the English phrase calls read. */
const TONE_KEYS: Record<AgentTone, string> = {
  professional: "professional",
  "warm and direct": "warmDirect",
  "professional and friendly": "professionalFriendly",
  "friendly and casual": "casual",
  "calm and reassuring": "calm",
};

function isAgentTone(value: string): value is AgentTone {
  return (agentTones as readonly string[]).includes(value);
}

type AgentSectionProps = { businessId: string; agentId: string; canManage: boolean };

/** An agent's name, greeting, voice and tone. */
export function AgentIdentitySection({ agentId, businessId, canManage }: AgentSectionProps) {
  const { t } = useTranslation(["agent", "common"]);
  const telemetry = useTelemetry();
  const query = useAgentSettingsQuery(businessId, agentId);
  const save = useSaveAgent(businessId, agentId);
  const profile = query.data?.profile;
  const loading = !businessId || !agentId || query.isLoading;
  const [voice, setVoice] = useState<AgentVoice>(normalizeAgentVoice(undefined));
  const [voiceSaving, setVoiceSaving] = useState(false);
  const [voiceDialogOpen, setVoiceDialogOpen] = useState(false);
  const describeVoice = useVoiceDescription();
  const voicePreview = useVoicePreview(query.data?.business?.defaultLocale ?? "en");
  const savedVoice = profile?.voice;
  // The row follows the saved voice when it loads or another agent opens.
  useEffect(() => { setVoice(normalizeAgentVoice(savedVoice)); }, [agentId, savedVoice]);
  const savedTone = profile?.tone ?? "";
  const [tone, setTone] = useState(savedTone);
  const [toneSaving, setToneSaving] = useState(false);
  useEffect(() => { setTone(savedTone); }, [agentId, savedTone]);
  const toneLabel = (value: string) => (isAgentTone(value) ? t(`agent:fields.tone.options.${TONE_KEYS[value]}`) : value);
  // A tone set through the API that isn't one of the dashboard's stays listed, under its own words.
  const toneChoices = [...(tone && !isAgentTone(tone) ? [tone] : []), ...agentTones];

  async function saveText(setting: "name" | "greeting", value: string): Promise<boolean> {
    if (!canManage || !profile) return false;
    try {
      await save({ [setting]: value });
      telemetry.track("web.agent.settings_saved", { businessId, setting });
      toast.success(t("agent:actions.saved"));
      return true;
    } catch {
      toast.error(t("agent:actions.saveFailed"));
      return false;
    }
  }

  async function saveTone(next: string) {
    if (!canManage || !profile || next === tone) return;
    const previous = tone;
    setTone(next);
    setToneSaving(true);
    try {
      await save({ tone: next });
      telemetry.track("web.agent.settings_saved", { businessId, setting: "tone" });
      toast.success(t("agent:actions.saved"));
    } catch {
      setTone(previous);
      toast.error(t("agent:actions.saveFailed"));
    } finally {
      setToneSaving(false);
    }
  }

  async function saveVoice(next: AgentVoice): Promise<boolean> {
    if (!canManage || !profile) return false;
    setVoiceSaving(true);
    try {
      await save({ voice: next });
      // Only now: the dialog shows the current voice as in use, and a failed save keeps the pick.
      setVoice(next);
      telemetry.track("web.agent.settings_saved", { businessId, setting: "voice" });
      toast.success(t("agent:actions.saved"));
      return true;
    } catch {
      toast.error(t("agent:actions.saveFailed"));
      return false;
    } finally {
      setVoiceSaving(false);
    }
  }

  return (
    <section aria-busy={loading || undefined} className="flex flex-col gap-3">
      <h2 className="type-title">{t("agent:identity.title")}</h2>
      <Surface className="flex flex-col">
        <TextSettingRow description={t("agent:fields.name.hint")} disabled={loading || !profile} id="agent-name" label={t("agent:fields.name.label")} maxLength={AGENT_NAME_MAX_LENGTH} onSave={(value) => saveText("name", value)} placeholder={t("agent:fields.name.placeholder")} readOnly={!canManage} singleLine value={profile?.name ?? ""} />
        <TextSettingRow description={t("agent:fields.greeting.hint")} disabled={loading || !profile} id="agent-greeting" label={t("agent:fields.greeting.label")} maxLength={AGENT_TEXT_MAX_LENGTH} note={t("agent:fields.greeting.notice")} onSave={(value) => saveText("greeting", value)} placeholder={t("agent:fields.greeting.placeholder")} readOnly={!canManage} value={profile?.greeting ?? ""} />
        <Item className={settingRowClassName} variant="default">
          <ItemContent>
            <ItemTitle>{t("agent:fields.voice.label")}</ItemTitle>
            {loading ? <HiddenTextSkeleton className="type-body">{t("agent:fields.voice.summary", { voice: voiceName(voice), traits: describeVoice(voice) })}</HiddenTextSkeleton> : <ItemDescription>{t("agent:fields.voice.summary", { voice: voiceName(voice), traits: describeVoice(voice) })}</ItemDescription>}
          </ItemContent>
          <ItemActions className="w-full sm:w-auto">
            {loading ? (
              <Skeleton aria-hidden="true" className="inline-flex h-8 items-center rounded-full px-3 type-button-sm"><span className="invisible">{t("agent:fields.voice.change")}</span></Skeleton>
            ) : (
              <Button disabled={!profile || !canManage} onClick={() => setVoiceDialogOpen(true)} size="sm" type="button" variant="outline">{t("agent:fields.voice.change")}</Button>
            )}
          </ItemActions>
        </Item>
        <Item className={settingRowClassName} variant="default">
          <ItemContent>
            <ItemTitle>{t("agent:fields.tone.label")}</ItemTitle>
          </ItemContent>
          <ItemActions className="w-full sm:w-auto">
            {loading ? (
              <Skeleton className="h-10 w-full rounded-xl sm:w-60" />
            ) : (
              <Select
                disabled={toneSaving || !profile || !canManage}
                items={toneChoices.map((value) => ({ value, label: toneLabel(value) }))}
                onValueChange={(value) => { if (typeof value === "string") void saveTone(value); }}
                value={tone}
              >
                <SelectTrigger aria-label={t("agent:fields.tone.label")} className="w-full sm:w-auto sm:min-w-60 sm:max-w-80" id="agent-tone" loading={toneSaving}>
                  {/* A tone written through the API can be a sentence, so it ends in an ellipsis. */}
                  <SelectValue className="min-w-0 overflow-hidden">{(value: string) => <span className="truncate">{toneLabel(value)}</span>}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {toneChoices.map((value) => <SelectItem key={value} value={value}>{toneLabel(value)}</SelectItem>)}
                  </SelectGroup>
                </SelectContent>
              </Select>
            )}
          </ItemActions>
        </Item>
        <VoiceDialog current={voice} onOpenChange={setVoiceDialogOpen} onSave={saveVoice} open={voiceDialogOpen} preview={voicePreview} saving={voiceSaving} />
      </Surface>
    </section>
  );
}
