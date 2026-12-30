"use client";

import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";

import { BROWSER_TIMEZONE_HEADER, currentBrowserTimezone } from "@/lib/browser-timezone";
import { requestJson } from "@/lib/request-json";
import { intlLocale } from "@lobbystack/shared";
import { NumberRegistrationFormSkeleton } from "./loading-skeletons";
import { useStartExtraNumbersCheckout } from "./extra-numbers-checkout";
import { Button, buttonVariants } from "./ui/button";
import { Field, FieldError, FieldLabel, FieldLegend, FieldSet } from "./ui/field";
import { Input } from "./ui/input";
import { NativeSelect, NativeSelectOption } from "./ui/native-select";
import { Status, type StatusVariant } from "./ui/status";
import { Item, ItemActions, ItemContent, ItemTitle } from "./ui/item";

// A business's own registration with the carrier, for a country whose
// regulator wants the business on the paperwork. The form is the carrier's,
// read from /api/phone-numbers/registrations/requirements; the files go
// straight on to the carrier. See docs/specs/international-numbers.md.

type Requirements = {
  countryCode: string;
  fields: Array<{ key: string; label: string; input: "text" | "email" | "url" | "date" }>;
  documents: Array<{ key: string; label: string; types: Array<{ type: string; label: string }> }>;
  address: boolean;
  fileTypes: string[];
};

export type NumberRegistrationSummary = { id: string; countryCode: string; kind: string; status: "in_review" | "approved" | "rejected" | "failed"; rejectedFields: string[]; monthlyPriceCents: number | null };

const STATUS_VARIANTS: Record<NumberRegistrationSummary["status"], StatusVariant> = { in_review: "info", approved: "success", rejected: "danger", failed: "danger" };

function monthlyPrice(cents: number, language: string): string {
  return new Intl.NumberFormat(intlLocale(language), { style: "currency", currency: "USD" }).format(cents / 100);
}

export function numberRegistrationsQueryKey(businessId: string) {
  return ["number-registrations", businessId] as const;
}

/** The business's registrations, newest first. */
export function useNumberRegistrations(businessId: string | undefined) {
  return useQuery({ queryKey: numberRegistrationsQueryKey(businessId ?? ""), enabled: Boolean(businessId), queryFn: () => requestJson<{ registrations: NumberRegistrationSummary[] }>(`/api/phone-numbers/registrations?businessId=${encodeURIComponent(businessId!)}`) });
}

/** The newest registration still open or turned down, which decides what the page shows. */
export function currentRegistration(registrations: readonly NumberRegistrationSummary[] | undefined, countryCode: string | null): NumberRegistrationSummary | undefined {
  return registrations?.find((registration) => !countryCode || registration.countryCode === countryCode);
}

async function submitRegistration(input: { businessId: string; countryCode: string; form: FormData }): Promise<{ id: string }> {
  const zone = currentBrowserTimezone();
  const response = await fetch(`/api/phone-numbers/registrations?businessId=${encodeURIComponent(input.businessId)}&countryCode=${encodeURIComponent(input.countryCode)}`, { method: "POST", body: input.form, credentials: "include", headers: zone ? { [BROWSER_TIMEZONE_HEADER]: zone } : {} });
  const payload = await response.json().catch(() => null) as { id?: string; error?: string; code?: string; fields?: string[] } | null;
  if (!response.ok) throw Object.assign(new Error(payload?.error ?? "Request failed."), { code: payload?.code, fields: payload?.fields ?? [] });
  return { id: payload?.id ?? "" };
}

function submitErrorKey(code: string | undefined): string {
  if (code === "number_trial_unavailable") return "phoneNumber.planRequired";
  if (code === "partner_number_limit_reached") return "phoneNumber.partnerTierRequired.description";
  if (code === "partner_numbers_unavailable") return "phoneNumber.partnerNumbersUnavailable.description";
  return code === "number_registration_unavailable" || code === "phone_not_accepted" ? "phoneNumber.registration.unavailable" : "phoneNumber.registration.submitFailed";
}

function useRegistrationLabels() {
  const { t, i18n } = useTranslation("settings");
  const known = (group: "fields" | "documents" | "types", key: string, fallback: string) => {
    const path = `phoneNumber.registration.${group}.${key}`;
    return i18n.exists(path, { ns: "settings" }) ? t(path) : fallback;
  };
  return { t, i18n, known };
}

/** The carrier's form for the country: fields, the address, and one file for each document. */
export function NumberRegistrationForm({ businessId, countryCode, onSubmitted, onRefused }: { businessId: string; countryCode: string; onSubmitted: () => void; onRefused?: (() => void) | undefined }) {
  const { t, i18n, known } = useRegistrationLabels();
  const queryClient = useQueryClient();
  const [flagged, setFlagged] = useState<string[]>([]);
  const addOn = useStartExtraNumbersCheckout(businessId, undefined, { forRegistration: true });
  const read = useQuery({
    queryKey: ["number-registration-requirements", businessId, countryCode],
    queryFn: () => requestJson<{ requirements: Requirements; monthlyPriceCents: number | null }>(`/api/phone-numbers/registrations/requirements?businessId=${encodeURIComponent(businessId)}&countryCode=${encodeURIComponent(countryCode)}`),
    staleTime: 60 * 60_000,
  });
  const submit = useMutation({
    mutationFn: (form: FormData) => submitRegistration({ businessId, countryCode, form }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: numberRegistrationsQueryKey(businessId) });
      onSubmitted();
    },
    onError: (error) => {
      setFlagged((error as { fields?: string[] }).fields ?? []);
      // A trial the checks refused, or a mobile they didn't take: the page shows the plans or the phone step instead.
      if (["number_trial_unavailable", "phone_not_accepted"].includes((error as { code?: string }).code ?? "")) onRefused?.();
    },
    meta: { inlineError: true },
  });
  const labels = { businessName: t("phoneNumber.registration.businessName"), address: t("phoneNumber.registration.address.title"), submit: t("phoneNumber.registration.submit") };
  if (read.isLoading) return <NumberRegistrationFormSkeleton labels={labels} />;
  if (!read.data) return <FieldError>{t(read.error && (read.error as { code?: string }).code === "number_registration_unavailable" ? "phoneNumber.registration.unavailable" : "phoneNumber.registration.loadFailed")}</FieldError>;
  const { requirements, monthlyPriceCents } = read.data;
  const invalid = (key: string) => flagged.includes(key);
  const check = (key: string) => invalid(key) ? <FieldError>{t("phoneNumber.registration.check")}</FieldError> : null;

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const form = new FormData();
    form.set("businessName", String(data.get("businessName") ?? ""));
    form.set("fields", JSON.stringify(Object.fromEntries(requirements.fields.map((field) => [field.key, String(data.get(`field:${field.key}`) ?? "")]))));
    if (requirements.address) form.set("address", JSON.stringify({ street: data.get("street"), postalCode: data.get("postalCode"), city: data.get("city") }));
    for (const document of requirements.documents) {
      const file = (event.currentTarget.elements.namedItem(`document:${document.key}`) as HTMLInputElement | null)?.files?.[0];
      if (file && file.size > 0) form.set(`document:${document.key}`, file);
      form.set(`documentType:${document.key}`, String(data.get(`documentType:${document.key}`) ?? document.types[0]?.type ?? ""));
    }
    setFlagged([]);
    submit.mutate(form);
  };

  return (
    <form className="flex flex-col gap-6" noValidate onSubmit={onSubmit}>
      {monthlyPriceCents !== null ? <p className="type-body-muted">{t("phoneNumber.registration.price", { price: monthlyPrice(monthlyPriceCents, i18n.resolvedLanguage ?? i18n.language) })}</p> : null}
      <Field data-invalid={invalid("business_name") || undefined}>
        <FieldLabel htmlFor="registration-business-name">{labels.businessName}</FieldLabel>
        <Input aria-invalid={invalid("business_name") || undefined} autoComplete="organization" id="registration-business-name" name="businessName" required />
        {check("business_name")}
      </Field>
      {requirements.fields.map((field) => (
        <Field data-invalid={invalid(field.key) || undefined} key={field.key}>
          <FieldLabel htmlFor={`registration-${field.key}`}>{known("fields", field.key, field.label)}</FieldLabel>
          <Input aria-invalid={invalid(field.key) || undefined} id={`registration-${field.key}`} name={`field:${field.key}`} required type={field.input} />
          {check(field.key)}
        </Field>
      ))}
      {requirements.address ? (
        <FieldSet data-invalid={invalid("address") || undefined}>
          <FieldLegend>{labels.address}</FieldLegend>
          <Field>
            <FieldLabel htmlFor="registration-street">{t("phoneNumber.registration.address.street")}</FieldLabel>
            <Input aria-invalid={invalid("address") || undefined} autoComplete="street-address" id="registration-street" name="street" required />
          </Field>
          <div className="grid gap-4 sm:grid-cols-[10rem_1fr]">
            <Field>
              <FieldLabel htmlFor="registration-postal-code">{t("phoneNumber.registration.address.postalCode")}</FieldLabel>
              <Input aria-invalid={invalid("address") || undefined} autoComplete="postal-code" id="registration-postal-code" name="postalCode" required />
            </Field>
            <Field>
              <FieldLabel htmlFor="registration-city">{t("phoneNumber.registration.address.city")}</FieldLabel>
              <Input aria-invalid={invalid("address") || undefined} autoComplete="address-level2" id="registration-city" name="city" required />
            </Field>
          </div>
          {check("address")}
        </FieldSet>
      ) : null}
      {requirements.documents.map((document) => (
        <FieldSet data-invalid={invalid(document.key) || undefined} key={document.key}>
          <FieldLegend>{known("documents", document.key, document.label)}</FieldLegend>
          {document.types.length > 1 ? (
            <Field>
              <FieldLabel htmlFor={`registration-type-${document.key}`}>{t("phoneNumber.registration.documentType")}</FieldLabel>
              <NativeSelect className="w-full" id={`registration-type-${document.key}`} name={`documentType:${document.key}`}>
                {document.types.map((type) => <NativeSelectOption key={type.type} value={type.type}>{known("types", type.type, type.label)}</NativeSelectOption>)}
              </NativeSelect>
            </Field>
          ) : <input name={`documentType:${document.key}`} type="hidden" value={document.types[0]?.type ?? ""} />}
          <Field>
            <FieldLabel htmlFor={`registration-file-${document.key}`}>{t("phoneNumber.registration.file")}</FieldLabel>
            <RegistrationFileInput accept={requirements.fileTypes.join(",")} id={`registration-file-${document.key}`} invalid={invalid(document.key)} name={`document:${document.key}`} />
          </Field>
          {check(document.key)}
        </FieldSet>
      ))}
      {submit.isError && (submit.error as { code?: string }).code === "extra_numbers_subscription_required" ? (
        <div className="flex flex-col gap-3">
          <FieldError>{t("phoneNumber.registration.addOnRequired")}</FieldError>
          <Button className="w-full sm:w-fit" disabled={addOn.pending} onClick={addOn.start} type="button" variant="outline">{t("billing.addOns.get")}</Button>
        </div>
      ) : submit.isError && !flagged.length ? <FieldError>{t(submitErrorKey((submit.error as { code?: string }).code))}</FieldError> : null}
      <Button className="w-full sm:w-fit" disabled={submit.isPending} type="submit">{submit.isPending ? t("phoneNumber.registration.submitting") : labels.submit}</Button>
    </form>
  );
}

/**
 * A file input whose button and file name are in the dashboard's language. A
 * browser's own file input labels itself in the browser's language.
 */
function RegistrationFileInput({ accept, id, invalid, name }: { accept: string; id: string; invalid: boolean; name: string }) {
  const { t } = useTranslation("settings");
  const [fileName, setFileName] = useState<string | null>(null);
  return (
    <div className="flex min-w-0 items-center gap-3">
      <input accept={accept} aria-invalid={invalid || undefined} className="peer sr-only" id={id} name={name} onChange={(event) => setFileName(event.target.files?.[0]?.name ?? null)} required type="file" />
      <label className={buttonVariants({ variant: "outline", size: "sm", className: "shrink-0 cursor-pointer peer-focus-visible:border-ring peer-focus-visible:ring-3 peer-focus-visible:ring-ring/50" })} htmlFor={id}>{t("phoneNumber.registration.chooseFile")}</label>
      <span className="min-w-0 truncate text-sm text-muted-foreground">{fileName ?? t("phoneNumber.registration.noFile")}</span>
    </div>
  );
}

/** Where the business's registration stands, with a way to send its documents again once turned down. */
export function NumberRegistrationStatus({ registration, onResubmit }: { registration: NumberRegistrationSummary; onResubmit?: (() => void) | undefined }) {
  const { t, i18n } = useTranslation("settings");
  const country = new Intl.DisplayNames([i18n.resolvedLanguage ?? i18n.language], { type: "region" }).of(registration.countryCode) ?? registration.countryCode;
  return (
    <Item variant="outline">
      <ItemContent>
        <ItemTitle>{t("phoneNumber.registration.statusTitle", { country })}</ItemTitle>
        <Status variant={STATUS_VARIANTS[registration.status]}>{t(`phoneNumber.registration.status.${registration.status}`)}</Status>
      </ItemContent>
      {onResubmit && (registration.status === "rejected" || registration.status === "failed") ? <ItemActions><Button onClick={onResubmit} size="sm" variant="outline">{t("phoneNumber.registration.resubmit")}</Button></ItemActions> : null}
    </Item>
  );
}

/**
 * The registration for one country: its status once sent, or the form. A
 * turned-down one opens the form again on request.
 */
export function NumberRegistrationPanel({ businessId, countryCode, allowResubmit = true, onSubmitted, onRefused }: { businessId: string; countryCode: string; allowResubmit?: boolean; onSubmitted?: () => void; onRefused?: () => void }) {
  const { t } = useTranslation("settings");
  const registrations = useNumberRegistrations(businessId);
  const [resubmitting, setResubmitting] = useState(false);
  if (registrations.isLoading) return <NumberRegistrationFormSkeleton labels={{ businessName: t("phoneNumber.registration.businessName"), address: t("phoneNumber.registration.address.title"), submit: t("phoneNumber.registration.submit") }} />;
  const current = currentRegistration(registrations.data?.registrations, countryCode);
  if (current && !resubmitting) return <NumberRegistrationStatus onResubmit={allowResubmit ? () => setResubmitting(true) : undefined} registration={current} />;
  return <NumberRegistrationForm businessId={businessId} countryCode={countryCode} onRefused={onRefused} onSubmitted={() => { setResubmitting(false); onSubmitted?.(); }} />;
}
