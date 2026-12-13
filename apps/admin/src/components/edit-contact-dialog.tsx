"use client";

import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { ADDRESS_COUNTRY_CODES, apiContactUpdateSchema } from "@lobbystack/shared";

import { FieldControlSkeleton, HiddenTextSkeleton } from "@/components/loading-skeletons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { PhoneField, type PhoneFieldValue } from "@/components/phone-field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { intlLocale } from "@/lib/locale";
import { requestJson } from "@/lib/request-json";

/** A contact's postal address as the dashboard reads it. */
export type EditableContactAddress = { lines: string[]; city: string | null; region: string | null; postalCode: string | null; country: string | null };
type EditableContact = { id: string; name: string | null; phone?: string | null; email: string | null };
/** The address as the PATCH request takes it: null removes it. */
type AddressBody = { lines: string[]; city: string | null; region: string | null; postal_code: string | null; country: string | null } | null;
type ContactDetails = { id: string; name?: string | null; phone?: string; email?: string | null; address?: AddressBody };
type AddressForm = { line1: string; line2: string; city: string; region: string; postalCode: string; country: string };

const NO_COUNTRY = "none";
const emptyAddress: AddressForm = { line1: "", line2: "", city: "", region: "", postalCode: "", country: "" };

function addressForm(address: EditableContactAddress | null | undefined): AddressForm {
  if (!address) return emptyAddress;
  // The form has two street lines; a third one from the API joins the second.
  return { line1: address.lines[0] ?? "", line2: address.lines.slice(1).join(", "), city: address.city ?? "", region: address.region ?? "", postalCode: address.postalCode ?? "", country: address.country ?? "" };
}

function addressBody(form: AddressForm): AddressBody {
  const text = (value: string) => value.trim() || null;
  const body = { lines: [form.line1, form.line2].map((line) => line.trim()).filter(Boolean), city: text(form.city), region: text(form.region), postal_code: text(form.postalCode), country: form.country || null };
  return body.lines.length || body.city || body.region || body.postal_code || body.country ? body : null;
}

/**
 * Corrects a contact's name, phone, email or address, for example a name the agent misheard. A cleared name, email
 * or address is removed; a phone can change but not go. Without an `address`, the dialog reads it from the contact's
 * detail, and the address fields wait for it, so a save never replaces an address the form hasn't shown.
 */
export function EditContactDialog({ address: savedAddress, businessId, contact, onOpenChange }: { address?: EditableContactAddress | null; businessId: string; contact: EditableContact | null; onOpenChange: (open: boolean) => void }) {
  const { i18n, t } = useTranslation("contacts");
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState<PhoneFieldValue>({ phone: "", incomplete: false });
  const phoneId = useId();
  // The phone field picks its country from the number it starts with, so it waits until the contact is loaded into the form.
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [address, setAddress] = useState<AddressForm>(emptyAddress);
  const [error, setError] = useState<string | null>(null);
  const countryId = useId();
  const detail = useQuery({
    queryKey: ["contact", businessId, contact?.id],
    queryFn: () => requestJson<{ address?: EditableContactAddress | null }>(`/api/contacts/${encodeURIComponent(contact!.id)}?businessId=${encodeURIComponent(businessId)}`),
    enabled: contact !== null && savedAddress === undefined,
  });
  // undefined until the address is known.
  const knownAddress = savedAddress !== undefined ? savedAddress : detail.data ? (detail.data.address ?? null) : undefined;
  const countries = useMemo(() => {
    const names = new Intl.DisplayNames([intlLocale(i18n.language)], { type: "region", fallback: "code" });
    const collator = new Intl.Collator(intlLocale(i18n.language));
    return ADDRESS_COUNTRY_CODES.map((code) => ({ code, label: names.of(code) ?? code })).sort((left, right) => collator.compare(left.label, right.label));
  }, [i18n.language]);

  useEffect(() => {
    if (!contact) return;
    setName(contact.name ?? "");
    setPhone({ phone: contact.phone ?? "", incomplete: false });
    setEmail(contact.email ?? "");
    setLoadedId(contact.id);
    setError(null);
  }, [contact]);

  const [addressLoadedFor, setAddressLoadedFor] = useState<string | null>(null);
  useEffect(() => {
    if (!contact || knownAddress === undefined) return;
    setAddress(addressForm(knownAddress));
    setAddressLoadedFor(contact.id);
  }, [contact, knownAddress]);
  const addressReady = addressLoadedFor === contact?.id && knownAddress !== undefined;

  const save = useMutation({
    mutationFn: ({ id, ...details }: ContactDetails) => requestJson(`/api/contacts/${encodeURIComponent(id)}?businessId=${encodeURIComponent(businessId)}`, { method: "PATCH", body: JSON.stringify(details) }),
    onError: (caught) => setError(t((caught as { code?: string }).code === "contact_exists" ? "create.exists" : "edit.failed")),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["contacts", businessId] });
      void queryClient.invalidateQueries({ queryKey: ["contact", businessId] });
      toast.success(t("edit.saved"));
      onOpenChange(false);
    },
  });

  // Only a field that differs from the saved contact is sent, so an unchanged save writes nothing.
  const nextName = name.trim() || null;
  const nextEmail = email.trim() || null;
  // A cleared or half-typed number is an edit too: Save stays enabled so it can say why that number can't be saved.
  const phoneEdited = contact ? phone.incomplete || phone.phone !== (contact.phone ?? "") : false;
  const nextAddress = addressBody(address);
  const addressChanged = addressReady && JSON.stringify(nextAddress) !== JSON.stringify(addressBody(addressForm(knownAddress)));
  const changes = contact ? {
    ...(nextName !== (contact.name ?? null) ? { name: nextName } : {}),
    ...(phone.phone && phone.phone !== (contact.phone ?? "") ? { phone: phone.phone } : {}),
    ...(nextEmail !== (contact.email ?? null) ? { email: nextEmail } : {}),
    ...(addressChanged ? { address: nextAddress } : {}),
  } : {};
  const setAddressField = (field: keyof AddressForm) => (value: string) => setAddress((current) => ({ ...current, [field]: value }));
  const changed = Object.keys(changes).length > 0 || phoneEdited;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!contact || !changed) return;
    // A number can be changed but not removed, and a half-typed one can't be saved.
    if (phone.incomplete || (!phone.phone && contact.phone)) { setError(t("create.phoneInvalid")); return; }
    if (email.trim() && !apiContactUpdateSchema.shape.email.safeParse(email.trim()).success) { setError(t("edit.invalidEmail")); return; }
    setError(null);
    save.mutate({ id: contact.id, ...changes });
  };

  return (
    <Dialog onOpenChange={(open) => { if (!save.isPending) onOpenChange(open); }} open={contact !== null}>
      <DialogContent className="max-h-[calc(100svh-2rem)] overflow-x-hidden overflow-y-auto">
        <form className="grid gap-6" noValidate onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>{t("edit.title")}</DialogTitle>
          </DialogHeader>
          <FieldGroup className="gap-4">
            <Field><FieldLabel htmlFor="edit-contact-name">{t("edit.name")}</FieldLabel><Input autoComplete="off" className="ph-mask" id="edit-contact-name" maxLength={200} onChange={(event) => setName(event.target.value)} placeholder={t("edit.namePlaceholder")} value={name} /></Field>
            <Field><FieldLabel htmlFor={phoneId}>{t("create.phone")}</FieldLabel>{loadedId === contact?.id ? <PhoneField countryLabel={t("create.phoneCountry")} id={phoneId} onChange={setPhone} value={phone.phone} /> : <FieldControlSkeleton />}</Field>
            <Field><FieldLabel htmlFor="edit-contact-email">{t("edit.email")}</FieldLabel><Input autoComplete="off" className="ph-mask" id="edit-contact-email" maxLength={320} onChange={(event) => setEmail(event.target.value)} placeholder={t("edit.emailPlaceholder")} type="email" value={email} /></Field>
            <FieldSet className="gap-4">
              <FieldLegend variant="label">{t("edit.address.title")}</FieldLegend>
              {addressReady ? <>
              <Field><FieldLabel htmlFor="edit-contact-address-line1">{t("edit.address.line1")}</FieldLabel><Input autoComplete="off" className="ph-mask" id="edit-contact-address-line1" maxLength={200} onChange={(event) => setAddressField("line1")(event.target.value)} value={address.line1} /></Field>
              <Field><FieldLabel htmlFor="edit-contact-address-line2">{t("edit.address.line2")}</FieldLabel><Input autoComplete="off" className="ph-mask" id="edit-contact-address-line2" maxLength={200} onChange={(event) => setAddressField("line2")(event.target.value)} value={address.line2} /></Field>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field><FieldLabel htmlFor="edit-contact-address-city">{t("edit.address.city")}</FieldLabel><Input autoComplete="off" className="ph-mask" id="edit-contact-address-city" maxLength={120} onChange={(event) => setAddressField("city")(event.target.value)} value={address.city} /></Field>
                <Field><FieldLabel htmlFor="edit-contact-address-region">{t("edit.address.region")}</FieldLabel><Input autoComplete="off" className="ph-mask" id="edit-contact-address-region" maxLength={120} onChange={(event) => setAddressField("region")(event.target.value)} value={address.region} /></Field>
                <Field><FieldLabel htmlFor="edit-contact-address-postal-code">{t("edit.address.postalCode")}</FieldLabel><Input autoComplete="off" className="ph-mask" id="edit-contact-address-postal-code" maxLength={32} onChange={(event) => setAddressField("postalCode")(event.target.value)} value={address.postalCode} /></Field>
                <Field>
                  <FieldLabel htmlFor={countryId}>{t("edit.address.country")}</FieldLabel>
                  <Select onValueChange={(next: string | null) => setAddressField("country")(!next || next === NO_COUNTRY ? "" : next)} value={address.country || NO_COUNTRY}>
                    <SelectTrigger className="w-full" id={countryId}>
                      <SelectValue>{(selected: string | null) => (selected && selected !== NO_COUNTRY ? countries.find((country) => country.code === selected)?.label ?? selected : t("edit.address.noCountry"))}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NO_COUNTRY}>{t("edit.address.noCountry")}</SelectItem>
                      {countries.map((country) => <SelectItem key={country.code} value={country.code}>{country.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </Field>
              </div>
              </> : <AddressFieldsSkeleton t={t} />}
            </FieldSet>
            {error ? <FieldError>{error}</FieldError> : null}
          </FieldGroup>
          <DialogFooter>
            <Button disabled={save.isPending} onClick={() => onOpenChange(false)} type="button" variant="outline">{t("edit.cancel")}</Button>
            <Button disabled={!changed} loading={save.isPending} loadingLabel={t("edit.saving")} type="submit">{t("edit.save")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The address fields while the contact's address loads: each label, hidden, over a field-sized placeholder. */
function AddressFieldsSkeleton({ t }: { t: (key: string) => string }) {
  const field = (key: string) => <Field key={key}><HiddenTextSkeleton className="type-title leading-snug">{t(`edit.address.${key}`)}</HiddenTextSkeleton><FieldControlSkeleton /></Field>;
  return <div aria-busy="true" className="flex flex-col gap-4">{field("line1")}{field("line2")}<div className="grid gap-4 sm:grid-cols-2">{["city", "region", "postalCode", "country"].map(field)}</div></div>;
}
