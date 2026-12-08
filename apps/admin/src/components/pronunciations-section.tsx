"use client";

import { useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { normalizePronunciations, PRONUNCIATION_SAY_AS_MAX_LENGTH, PRONUNCIATION_WORD_MAX_LENGTH, type Pronunciation, type PronunciationError } from "@lobbystack/shared";

import { CredentialRowsSkeleton, HiddenTextSkeleton } from "@/components/loading-skeletons";
import { CredentialList, CredentialRow } from "@/components/credential-list";
import { useTelemetry } from "@/components/product-analytics";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Surface } from "@/components/ui/surface";
import { requestJson } from "@/lib/request-json";

type Problem = "wordRequired" | "sayAsRequired" | "duplicate" | "full" | "failed";

/** The entry being edited: its index in the list, or null for a new one. */
type Editing = { index: number | null; entry: Pronunciation };

const queryKey = (businessId: string) => ["pronunciations", businessId];

/** The editor's message for a list the server or the shared rules refused. */
function problemOf(error: Pick<PronunciationError, "field" | "problem">): Problem {
  if (error.problem === "duplicate") return "duplicate";
  if (error.problem === "too_many") return "full";
  if (error.problem === "empty") return error.field === "sayAs" ? "sayAsRequired" : "wordRequired";
  return "failed";
}

/**
 * The words every agent of the business says a set way on calls, such as
 * names, brands and streets: each word with how to say it, added and edited
 * in a dialog. Each change saves the whole list.
 */
export function PronunciationsSection({ businessId, canManage }: { businessId: string; canManage: boolean }) {
  const { t } = useTranslation("agent");
  const telemetry = useTelemetry();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: queryKey(businessId), queryFn: () => requestJson<{ pronunciations: Pronunciation[] }>(`/api/pronunciations?businessId=${encodeURIComponent(businessId)}`), enabled: Boolean(businessId) });
  const [editing, setEditing] = useState<Editing | null>(null);
  const save = useMutation({
    mutationFn: (pronunciations: Pronunciation[]) => requestJson<{ pronunciations: Pronunciation[] }>(`/api/pronunciations?businessId=${encodeURIComponent(businessId)}`, { method: "PUT", body: JSON.stringify({ pronunciations }) }),
    onSuccess: (saved) => {
      queryClient.setQueryData(queryKey(businessId), saved);
      telemetry.track("web.agent.settings_saved", { businessId, setting: "pronunciations" });
    },
  });
  const list = query.data?.pronunciations ?? [];
  const title = t("pronunciations.title");
  const addButton = canManage ? <Button onClick={() => setEditing({ index: null, entry: { word: "", sayAs: "" } })} size="sm"><Plus data-icon="inline-start" />{t("pronunciations.add")}</Button> : null;

  async function remove(index: number) {
    try {
      await save.mutateAsync(list.filter((_, position) => position !== index));
      toast.success(t("pronunciations.deleted"));
    } catch {
      toast.error(t("actions.saveFailed"));
    }
  }

  return (
    <section aria-busy={query.isLoading || undefined} aria-label={title} className="flex flex-col gap-3">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-3 px-1">
        <h2 className="type-section-title">{title}</h2>
        {query.isLoading && canManage ? <HiddenTextSkeleton skeletonClassName="h-8 w-fit rounded-full px-3 type-button-sm">{t("pronunciations.add")}</HiddenTextSkeleton> : list.length ? addButton : null}
      </div>
      {query.isLoading ? (
        <CredentialRowsSkeleton actions={canManage ? 2 : 0} />
      ) : list.length === 0 ? (
        <EmptyState action={addButton} title={t("pronunciations.empty")} />
      ) : (
        <Surface>
          <CredentialList label={title}>
            {list.map((entry, index) => (
              <CredentialRow
                actions={canManage ? (
                  <>
                    <Button aria-label={t("pronunciations.edit", { word: entry.word })} onClick={() => setEditing({ index, entry })} size="icon-sm" variant="ghost"><Pencil /></Button>
                    <Button aria-label={t("pronunciations.delete", { word: entry.word })} disabled={save.isPending} onClick={() => void remove(index)} size="icon-sm" variant="ghost"><Trash2 /></Button>
                  </>
                ) : undefined}
                key={entry.word}
                meta={[entry.sayAs]}
                name={entry.word}
              />
            ))}
          </CredentialList>
        </Surface>
      )}
      {/* Mounted only while open, so each word starts from its own values. */}
      {editing ? <PronunciationDialog editing={editing} list={list} onClose={() => setEditing(null)} onSave={(next) => save.mutateAsync(next)} /> : null}
    </section>
  );
}

function PronunciationDialog({ editing, list, onClose, onSave }: { editing: Editing; list: Pronunciation[]; onClose: () => void; onSave: (next: Pronunciation[]) => Promise<unknown> }) {
  const { t } = useTranslation("agent");
  const wordId = useId();
  const sayAsId = useId();
  const [word, setWord] = useState(editing.entry.word);
  const [sayAs, setSayAs] = useState(editing.entry.sayAs);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const next = editing.index === null ? [...list, { word, sayAs }] : list.map((entry, index) => index === editing.index ? { word, sayAs } : entry);
    // The shared rules catch an empty field or a word already listed before the request; the server holds the same ones.
    const checked = normalizePronunciations(next);
    if (!checked.ok) {
      setProblem(problemOf(checked.error));
      return;
    }
    setSaving(true);
    try {
      await onSave(checked.value);
      toast.success(t("actions.saved"));
      onClose();
    } catch (error) {
      const payload = (error as { payload?: Partial<PronunciationError> }).payload;
      setProblem(payload?.problem ? problemOf({ field: payload.field ?? null, problem: payload.problem }) : "failed");
      setSaving(false);
    }
  }

  const wordError = problem === "wordRequired" || problem === "duplicate";
  const sayAsError = problem === "sayAsRequired";
  return (
    <Dialog onOpenChange={(open) => { if (!open && !saving) onClose(); }} open>
      <DialogContent>
        <form className="grid gap-6" noValidate onSubmit={(event) => void submit(event)}>
          <DialogHeader>
            <DialogTitle>{t(editing.index === null ? "pronunciations.addTitle" : "pronunciations.editTitle")}</DialogTitle>
          </DialogHeader>
          <FieldGroup className="gap-4">
            <Field data-invalid={wordError || undefined}>
              <FieldLabel htmlFor={wordId}>{t("pronunciations.word")}</FieldLabel>
              <Input aria-describedby={wordError ? `${wordId}-error` : undefined} aria-invalid={wordError || undefined} autoComplete="off" id={wordId} maxLength={PRONUNCIATION_WORD_MAX_LENGTH} onChange={(event) => { setWord(event.target.value); setProblem(null); }} placeholder={t("pronunciations.wordPlaceholder")} value={word} />
              {wordError ? <FieldError id={`${wordId}-error`}>{t(`pronunciations.${problem}`)}</FieldError> : null}
            </Field>
            <Field data-invalid={sayAsError || undefined}>
              <FieldLabel htmlFor={sayAsId}>{t("pronunciations.sayAs")}</FieldLabel>
              <Input aria-describedby={sayAsError ? `${sayAsId}-error` : undefined} aria-invalid={sayAsError || undefined} autoComplete="off" id={sayAsId} maxLength={PRONUNCIATION_SAY_AS_MAX_LENGTH} onChange={(event) => { setSayAs(event.target.value); setProblem(null); }} placeholder={t("pronunciations.sayAsPlaceholder")} value={sayAs} />
              {sayAsError ? <FieldError id={`${sayAsId}-error`}>{t("pronunciations.sayAsRequired")}</FieldError> : null}
            </Field>
            {problem === "full" || problem === "failed" ? <FieldError>{t(`pronunciations.${problem}`)}</FieldError> : null}
          </FieldGroup>
          <DialogFooter>
            <Button disabled={saving} onClick={onClose} type="button" variant="outline">{t("pronunciations.cancel")}</Button>
            <Button loading={saving} loadingLabel={t("pronunciations.saving")} type="submit">{t("pronunciations.save")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
