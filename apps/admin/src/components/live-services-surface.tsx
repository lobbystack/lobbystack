"use client";

import { cn } from "@/lib/utils";

import { useTable, type PaginationState } from "@tanstack/react-table";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, HandHelping, MoreHorizontal, Pause, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { formatServicePrice, intlLocale, isDiscountPercent, servicePriceFromColumns, servicePriceTypes, type ServicePriceType } from "@lobbystack/shared";
import { HeaderActions } from "@/components/header-actions";
import { ConfirmActionDialog } from "@/components/confirm-action-dialog";
import { useActiveBusiness } from "@/hooks/use-active-business";
import { useSetupAction } from "@/lib/use-setup-action";
import { formatDateTime } from "@/lib/locale";
import { caretBefore, formatPriceTyping, parsePriceInput, priceInputMinor, priceInputValue } from "@/lib/price-input";
import { requestJson } from "@/lib/request-json";
import { DataTablePagination, paginationFeatures, useDataTablePaginationLabels } from "./data-table/pagination";
import { TableSearch } from "./data-table/table-search";
import { matchesSearch } from "./data-table/search-match";
import { DataTablePaginationSkeleton, HeaderButtonSkeleton, ServiceRowsSkeleton, ServicesPageSkeleton, TableSearchSkeleton } from "./loading-skeletons";
import { PageSurface } from "./page-surface";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { DurationPicker, formatDuration } from "./ui/duration-picker";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "./ui/input-group";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { Switch } from "./ui/switch";
import { Table, TableActionsColumn, TableBody, TableCard, TableCell, TableHead, TableHeader, TableRow } from "./ui/table";
import { Textarea } from "./ui/textarea";
import { Status } from "@/components/ui/status";
import { knowledgeStatusVariant } from "@/lib/status-variants";

export { formatPriceTyping, parsePriceInput, priceInputValue };

/** `calendarProvider` names the Cal.com or Calendly account whose event type sets the service's name, length and description. */
type Service = { id: string; name: string; slug: string; bookable?: boolean; durationMinutes: number | null; description: string | null; priceType: ServicePriceType; priceMinor: number | null; priceMaxMinor: number | null; discountPercent: number; active: boolean; createdAt: string; calendarProvider?: string | null };
type Catalog = { currency: string; services: Service[] };
type ServiceValues = { name: string; description: string; bookable: boolean; durationMinutes: string; priceType: ServicePriceType; price: string; priceMax: string; discountEnabled: boolean; discount: string; active: boolean };

const emptyValues: ServiceValues = { name: "", description: "", bookable: true, durationMinutes: "30", priceType: "fixed", price: "", priceMax: "", discountEnabled: false, discount: "", active: true };

type PriceError = "invalid" | "rangeIncomplete" | "rangeOrder" | "discountInvalid";

/** The price the editor's fields describe, or why they don't describe one. Empty amounts mean no price. */
export function readPrice(values: Pick<ServiceValues, "priceType" | "price" | "priceMax" | "discountEnabled" | "discount">, currency: string, locale: string): { priceType: ServicePriceType; priceMinor: number | null; priceMaxMinor: number | null; discountPercent: number } | { error: PriceError } {
  if (values.priceType === "in_person") return { priceType: "in_person", priceMinor: null, priceMaxMinor: null, discountPercent: 0 };
  const discountText = values.discountEnabled ? values.discount.trim() : "";
  const discountPercent = discountText ? Number(discountText) : 0;
  if (!/^(\d{1,3}(\.\d{0,2})?)?$/u.test(discountText) || !isDiscountPercent(discountPercent)) return { error: "discountInvalid" };
  const amount = priceInputMinor(parsePriceInput(values.price, currency, locale));
  if (values.priceType !== "range") return amount === undefined ? { error: "invalid" } : { priceType: values.priceType, priceMinor: amount, priceMaxMinor: null, discountPercent };
  const max = priceInputMinor(parsePriceInput(values.priceMax, currency, locale));
  if (amount === undefined || max === undefined) return { error: "invalid" };
  if ((amount === null) !== (max === null)) return { error: "rangeIncomplete" };
  if (amount !== null && max !== null && max <= amount) return { error: "rangeOrder" };
  return { priceType: "range", priceMinor: amount, priceMaxMinor: max, discountPercent };
}

/** A discount as the locale writes it, "12,5" in Serbian; grouping off for the editor's input. */
function formatPercent(value: number, locale: string, useGrouping = true): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 2, useGrouping }).format(value);
}

function serviceSlug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "") || "service";
}

function summarize(value: string, length = 72): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized.length > length ? `${normalized.slice(0, length - 3).trimEnd()}...` : normalized;
}

export function LiveServicesSurface() {
  const { i18n, t } = useTranslation("agent");
  const { t: tCommon } = useTranslation("common");
  const paginationLabels = useDataTablePaginationLabels("agent");
  const queryClient = useQueryClient();
  const [pagination, setPagination] = useState<PaginationState>({ pageIndex: 0, pageSize: 10 });
  const [search, setSearch] = useState("");
  const query = search.trim();
  const [editingService, setEditingService] = useState<Service | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [deleteCandidate, setDeleteCandidate] = useState<Service | null>(null);
  const { businesses, business } = useActiveBusiness();
  const canManage = business ? ["business_owner", "business_admin"].includes(business.role) : false;
  useSetupAction(canManage, useCallback((action: string) => { if (action !== "service") return false; setEditingService(null); setEditorOpen(true); return true; }, []));
  const catalog = useQuery({ queryKey: ["catalog", business?.businessId], enabled: Boolean(business), queryFn: () => requestJson<Catalog>(`/api/catalog?businessId=${encodeURIComponent(business!.businessId)}&limit=100`) });
  const invalidate = async () => { await queryClient.invalidateQueries({ queryKey: ["catalog", business?.businessId] }); };
  const saveService = useMutation({
    mutationFn: ({ service, values }: { service: Service | null; values: ServiceValues }) => {
      const price = readPrice(values, catalog.data?.currency ?? "USD", i18n.language);
      // The calendar sets a linked service's name, length, description and bookable status, so only the rest is saved.
      const synced = service?.calendarProvider ? {} : { name: values.name.trim(), slug: service?.slug ?? serviceSlug(values.name), bookable: values.bookable, durationMinutes: values.bookable ? Number(values.durationMinutes) : null, description: values.description.trim() || null };
      const payload = { ...synced, ...("error" in price ? {} : price), active: values.active };
      return service
        ? requestJson(`/api/catalog/${encodeURIComponent(service.id)}?businessId=${encodeURIComponent(business!.businessId)}`, { method: "PATCH", body: JSON.stringify(payload) })
        : requestJson("/api/catalog", { method: "POST", body: JSON.stringify({ businessId: business!.businessId, ...payload }) });
    },
    onSuccess: invalidate,
  });
  const deleteService = useMutation({ mutationFn: (service: Service) => requestJson(`/api/catalog/${encodeURIComponent(service.id)}?businessId=${encodeURIComponent(business!.businessId)}`, { method: "DELETE" }), onSuccess: invalidate });
  const toggleService = useMutation({ mutationFn: (service: Service) => requestJson(`/api/catalog/${encodeURIComponent(service.id)}?businessId=${encodeURIComponent(business!.businessId)}`, { method: "PATCH", body: JSON.stringify({ active: !service.active }) }), onSuccess: invalidate });
  const duplicateService = useMutation({
    mutationFn: (service: Service) => {
      const existing = catalog.data?.services ?? [];
      const names = new Set(existing.map((row) => row.name.toLowerCase()));
      const slugs = new Set(existing.map((row) => row.slug));
      let number = 1;
      const copyName = () => number === 1 ? t("sections.services.copyName", { name: service.name }) : t("sections.services.copyNameNumbered", { name: service.name, number });
      while (names.has(copyName().toLowerCase())) number += 1;
      const name = copyName();
      const base = serviceSlug(name);
      let slug = base;
      for (let suffix = 2; slugs.has(slug); suffix += 1) slug = `${base}-${suffix}`;
      const bookable = service.bookable !== false;
      return requestJson("/api/catalog", { method: "POST", body: JSON.stringify({ businessId: business!.businessId, name, slug, bookable, durationMinutes: bookable ? service.durationMinutes : null, description: service.description, priceType: service.priceType, priceMinor: service.priceMinor, priceMaxMinor: service.priceMaxMinor, discountPercent: service.discountPercent, active: service.active }) });
    },
    onSuccess: async () => { await invalidate(); toast.success(t("sections.services.duplicated")); },
    onError: () => { toast.error(t("sections.services.duplicateFailed")); },
  });
  const services = useMemo(() => {
    const collator = new Intl.Collator(i18n.resolvedLanguage ?? i18n.language, { numeric: true, sensitivity: "base" });
    const rows = [...(catalog.data?.services ?? [])].sort((left, right) => collator.compare(left.name, right.name));
    return rows;
  }, [catalog.data, i18n.language, i18n.resolvedLanguage]);
  const currency = catalog.data?.currency;
  const visibleServices = useMemo(() => {
    if (!query) return services;
    const locale = intlLocale(i18n.language);
    return services.filter((service) => {
      const price = currency ? servicePriceFromColumns(service, currency) : null;
      const priceText = price ? formatServicePrice(price, locale, { from: (amount) => t("sections.services.price.from", { amount }), range: (min, max) => t("sections.services.price.range", { min, max }), inPerson: t("sections.services.price.inPerson"), discounted: (_regular, percent, discounted) => t("sections.services.price.discounted", { price: discounted, percent: formatPercent(percent, locale) }) }) : t("sections.services.price.none");
      const durationText = service.bookable !== false && service.durationMinutes != null ? t("sections.services.durationValue", { duration: formatDuration(service.durationMinutes, locale) }) : t("sections.services.priceOnly");
      return matchesSearch(query, [service.name, service.description, priceText, durationText]);
    });
  }, [currency, i18n.language, query, services, t]);
  // Refetches after a duplicate or edit change `data`; stay on the page instead of jumping to the first.
  const table = useTable({ features: paginationFeatures, data: visibleServices, columns: [], autoResetPageIndex: false, onPaginationChange: setPagination, state: { pagination } });
  const pageRows = table.getRowModel().rows.map((row) => row.original);
  const loading = catalog.isLoading;

  useEffect(() => {
    const lastPage = Math.max(0, Math.ceil(visibleServices.length / pagination.pageSize) - 1);
    if (pagination.pageIndex > lastPage) setPagination((current) => ({ ...current, pageIndex: lastPage }));
  }, [visibleServices.length, pagination.pageIndex, pagination.pageSize]);

  if (businesses.isLoading) return <PageSurface title=""><div className="flex w-full flex-col gap-6">
    <HeaderActions><HeaderButtonSkeleton label={t("sections.services.addKnowledge")} /></HeaderActions>
    <ServicesPageSkeleton headings={[t("table.title"), t("table.preview"), t("sections.services.price.column"), t("table.status"), t("table.added")]} rowsPerPage={paginationLabels.rowsPerPage} />
  </div></PageSurface>;
  if (businesses.isError || catalog.isError) return <p className="type-body text-destructive">{t("sections.services.unavailable")}</p>;
  if (!business) return <PageSurface title=""><p className="type-body-muted">{t("empty.description")}</p></PageSurface>;

  return <PageSurface title=""><div className="flex w-full flex-col gap-6">
    <HeaderActions>{canManage ? loading ? <HeaderButtonSkeleton label={t("sections.services.addKnowledge")} /> : <Button onClick={() => { setEditingService(null); setEditorOpen(true); }}><Plus data-icon="inline-start" />{t("sections.services.addKnowledge")}</Button> : null}</HeaderActions>
    {loading ? <TableSearchSkeleton /> : services.length > 0 || query ? <TableSearch label={tCommon("tableSearch.services")} onValueChange={(value) => { setSearch(value); setPagination((current) => ({ ...current, pageIndex: 0 })); }} value={search} /> : null}
    <TableCard><Table className={cn("w-full table-fixed", (loading || pageRows.length > 0) && "min-w-[60rem]")}><colgroup><col className="w-[25%]" /><col className="w-[42%]" /><col className="w-[18%]" /><col className="w-[15%]" /><col className="w-48" /><TableActionsColumn /></colgroup><TableHeader empty={!(loading || pageRows.length > 0)}><TableRow><TableHead>{t("table.title")}</TableHead><TableHead>{t("table.preview")}</TableHead><TableHead>{t("sections.services.price.column")}</TableHead><TableHead>{t("table.status")}</TableHead><TableHead className="text-right">{t("table.added")}</TableHead><TableHead /></TableRow></TableHeader><TableBody aria-busy={loading || undefined}>{loading ? <ServiceRowsSkeleton rows={Math.min(pagination.pageSize, 10)} /> : pageRows.length ? pageRows.map((service) => {
      const bookable = service.bookable !== false;
      const preview = service.description ?? (bookable && service.durationMinutes != null ? t("sections.services.durationValue", { duration: formatDuration(service.durationMinutes, intlLocale(i18n.language)) }) : null);
      return <TableRow className={canManage ? "cursor-pointer" : undefined} key={service.id} onClick={() => { if (canManage) { setEditingService(service); setEditorOpen(true); } }}><TableCell className="max-w-0 overflow-hidden"><div className="flex min-w-0 items-center gap-2"><HandHelping aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" /><span className="block truncate type-item-title" title={service.name}>{summarize(service.name, 32)}</span>{service.calendarProvider ? <Status variant="neutral">{service.calendarProvider}</Status> : !bookable ? <Status variant="neutral">{t("sections.services.priceOnly")}</Status> : null}</div></TableCell><TableCell className="max-w-0 overflow-hidden">{preview ? <span className="block truncate type-body-muted" title={preview}>{summarize(preview)}</span> : <span className="text-muted-foreground">—</span>}</TableCell><TableCell className="truncate type-body whitespace-nowrap tabular-nums">{servicePriceFromColumns(service, catalog.data!.currency) ? formatServicePrice(servicePriceFromColumns(service, catalog.data!.currency)!, intlLocale(i18n.language), { from: (amount) => t("sections.services.price.from", { amount }), range: (min, max) => t("sections.services.price.range", { min, max }), inPerson: t("sections.services.price.inPerson"), discounted: (_regular, percent, discounted) => t("sections.services.price.discounted", { price: discounted, percent: formatPercent(percent, intlLocale(i18n.language)) }) }) : <span className="text-muted-foreground">{t("sections.services.price.none")}</span>}</TableCell><TableCell><Status variant={knowledgeStatusVariant(service.active ? "indexed" : "disabled")}>{service.active ? t("sections.services.status.indexed") : t("table.disabled")}</Status></TableCell><TableCell className="text-right type-body-muted">{formatDateTime(service.createdAt, i18n.resolvedLanguage ?? i18n.language, { dateStyle: "medium", timeStyle: "short" })}</TableCell><TableCell onClick={(event) => event.stopPropagation()}>{canManage ? <DropdownMenu><DropdownMenuTrigger render={<Button aria-label={t("actions.moreOptions")} size="icon-sm" variant="ghost"><MoreHorizontal /></Button>} /><DropdownMenuContent align="end" className="min-w-0 w-fit"><DropdownMenuItem onClick={() => { setEditingService(service); setEditorOpen(true); }}><Pencil />{t("sections.services.edit")}</DropdownMenuItem><DropdownMenuItem disabled={duplicateService.isPending} onClick={() => duplicateService.mutate(service)}><Copy />{t("sections.services.duplicate")}</DropdownMenuItem><DropdownMenuSeparator /><DropdownMenuItem onClick={() => toggleService.mutate(service)}>{service.active ? <Pause /> : <Play />}{service.active ? t("actions.disable") : t("actions.enable")}</DropdownMenuItem><DropdownMenuSeparator /><DropdownMenuItem onClick={() => setDeleteCandidate(service)} variant="destructive"><Trash2 />{t("actions.delete")}</DropdownMenuItem></DropdownMenuContent></DropdownMenu> : null}</TableCell></TableRow>;
    }) : <TableRow><TableCell className="h-24 text-center whitespace-normal text-muted-foreground" colSpan={6}>{query ? tCommon("tableSearch.noResults", { query }) : t("sections.services.emptyState")}</TableCell></TableRow>}</TableBody></Table></TableCard>
    {loading ? <DataTablePaginationSkeleton rowsPerPage={paginationLabels.rowsPerPage} /> : <DataTablePagination labels={paginationLabels} table={table} />}
    <ConfirmActionDialog pendingLabel={t("common:pending.deleting")} cancelLabel={t("actions.deleteCancel")} confirmLabel={t("actions.delete")} confirmVariant="destructive" description={t("sections.services.deleteDescription")} onConfirm={async () => { if (!deleteCandidate) return; await deleteService.mutateAsync(deleteCandidate); setDeleteCandidate(null); toast.success(t("actions.deleted")); }} onOpenChange={(open) => { if (!open) setDeleteCandidate(null); }} open={deleteCandidate !== null} pending={deleteService.isPending} title={t("sections.services.deleteTitle")} />
    <ServiceEditor currency={catalog.data?.currency ?? "USD"} editing={editingService} onOpenChange={(open) => { setEditorOpen(open); if (!open) setEditingService(null); }} open={editorOpen} pending={saveService.isPending} save={async (values) => { await saveService.mutateAsync({ service: editingService, values }); setEditorOpen(false); setEditingService(null); }} />
  </div></PageSurface>;
}

function ServiceEditor({ currency, editing, onOpenChange, open, pending, save }: { currency: string; editing: Service | null; onOpenChange: (open: boolean) => void; open: boolean; pending: boolean; save: (values: ServiceValues) => Promise<void> }) {
  const { i18n, t } = useTranslation("agent");
  const titleId = useId(); const bookableId = useId(); const durationId = useId(); const descriptionId = useId(); const activeId = useId(); const priceId = useId(); const discountId = useId();
  const discountInputRef = useRef<HTMLInputElement>(null);
  const [values, setValues] = useState<ServiceValues>(emptyValues);
  const [submitted, setSubmitted] = useState(false);
  useEffect(() => { if (open) { setValues(editing ? { name: editing.name, description: editing.description ?? "", bookable: editing.calendarProvider ? true : editing.bookable !== false, durationMinutes: editing.durationMinutes != null ? String(editing.durationMinutes) : "30", priceType: editing.priceType, price: priceInputValue(editing.priceMinor, currency, i18n.language), priceMax: priceInputValue(editing.priceMaxMinor, currency, i18n.language), discountEnabled: editing.discountPercent > 0, discount: editing.discountPercent > 0 ? String(editing.discountPercent) : "", active: editing.active } : emptyValues); setSubmitted(false); } }, [currency, editing, i18n.language, open]);
  const price = readPrice(values, currency, i18n.language);
  const priceValid = !("error" in price);
  const discountedPrice = values.discountEnabled && !("error" in price) && price.discountPercent > 0 ? servicePriceFromColumns(price, currency) : undefined;
  const discountPreview = discountedPrice ? formatServicePrice(discountedPrice, intlLocale(i18n.language), { from: (amount) => t("sections.services.price.from", { amount }), range: (min, max) => t("sections.services.price.range", { min, max }), inPerson: "", discounted: (regular, _percent, discounted) => t("sections.services.fields.price.discountPreview", { price: discounted, regular }) }) : null;
  const priceInvalid = submitted && !priceValid;
  const amountInput = (field: "price" | "priceMax", label: string) => <InputGroup className="w-full min-w-0"><InputGroupInput aria-describedby={priceInvalid ? `${priceId}-error` : undefined} aria-invalid={priceInvalid || undefined} aria-label={label} className="tabular-nums" inputMode="decimal" onChange={(event) => {
    const input = event.target;
    // Keep the caret before the same digits once grouping marks are added or removed.
    const digitsAfter = input.value.slice(input.selectionStart ?? input.value.length).replace(/\D/gu, "").length;
    const next = formatPriceTyping(input.value, currency, i18n.language);
    setValues((current) => ({ ...current, [field]: next }));
    requestAnimationFrame(() => { const caret = caretBefore(next, digitsAfter); input.setSelectionRange(caret, caret); });
  }} placeholder={t("sections.services.fields.price.placeholder")} type="text" value={values[field]} /><InputGroupAddon align="inline-end"><InputGroupText>{currency}</InputGroupText></InputGroupAddon></InputGroup>;
  const nameMissing = submitted && !values.name.trim();
  const durationValid = !values.bookable || (Number.isInteger(Number(values.durationMinutes)) && Number(values.durationMinutes) > 0);
  const durationInvalid = submitted && !durationValid;
  const syncedFrom = editing?.calendarProvider ?? null;
  return <Dialog onOpenChange={onOpenChange} open={open}><DialogContent className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)]"><DialogHeader><DialogTitle className="flex items-center gap-2">{t(editing ? "sections.services.editKnowledge" : "sections.services.addKnowledge")}{syncedFrom ? <Status variant="neutral">{syncedFrom}</Status> : null}</DialogTitle></DialogHeader><form className="flex min-h-0 flex-col gap-6" noValidate onSubmit={(event) => { event.preventDefault(); setSubmitted(true); if (!pending && values.name.trim() && durationValid && priceValid) void save(values); }}><div className="-m-1 min-h-0 overflow-x-hidden overflow-y-auto p-1"><FieldGroup><Field data-invalid={nameMissing || undefined}><FieldContent><FieldLabel htmlFor={titleId}>{t("sections.services.fields.title.label")}</FieldLabel></FieldContent><Input aria-describedby={nameMissing ? `${titleId}-error` : undefined} aria-invalid={nameMissing || undefined} disabled={Boolean(syncedFrom)} id={titleId} onChange={(event) => setValues((current) => ({ ...current, name: event.target.value }))} placeholder={t("sections.services.fields.title.placeholder")} value={values.name} />{nameMissing ? <FieldError id={`${titleId}-error`}>{t("sections.services.fields.title.required")}</FieldError> : null}</Field><Field orientation="horizontal"><FieldContent><FieldLabel htmlFor={bookableId}>{t("sections.services.fields.bookable.label")}</FieldLabel><FieldDescription>{t("sections.services.fields.bookable.hint")}</FieldDescription></FieldContent><Switch checked={syncedFrom ? true : values.bookable} disabled={Boolean(syncedFrom)} id={bookableId} onCheckedChange={(bookable) => setValues((current) => ({ ...current, bookable, ...(bookable && !Number(current.durationMinutes) ? { durationMinutes: "30" } : {}) }))} /></Field>{values.bookable ? <Field data-invalid={durationInvalid || undefined}><FieldContent><FieldLabel htmlFor={durationId}>{t("sections.services.fields.duration.label")}</FieldLabel><FieldDescription>{t("sections.services.fields.duration.hint")}</FieldDescription></FieldContent><DurationPicker aria-describedby={durationInvalid ? `${durationId}-error` : undefined} className="w-40" disabled={Boolean(syncedFrom)} columnLabels={{ hours: t("sections.services.fields.duration.hours"), minutes: t("sections.services.fields.duration.minutes") }} columnTitles={{ hours: t("sections.services.fields.duration.hoursTitle"), minutes: t("sections.services.fields.duration.minutesTitle") }} id={durationId} invalid={durationInvalid} locale={intlLocale(i18n.language)} onChange={(minutes) => setValues((current) => ({ ...current, durationMinutes: String(minutes) }))} value={Number(values.durationMinutes) || 0} />{durationInvalid ? <FieldError id={`${durationId}-error`}>{t("sections.services.fields.duration.required")}</FieldError> : null}</Field> : null}<Field data-invalid={priceInvalid || undefined}><FieldContent><FieldLabel htmlFor={priceId}>{t("sections.services.fields.price.label")}</FieldLabel><FieldDescription>{t("sections.services.fields.price.hint")}</FieldDescription></FieldContent><div className="flex flex-col gap-2"><Select items={servicePriceTypes.map((type) => ({ value: type, label: t(`sections.services.fields.price.types.${type}`) }))} onValueChange={(value) => setValues((current) => ({ ...current, priceType: value as ServicePriceType }))} value={values.priceType}><SelectTrigger className="w-full" id={priceId}><SelectValue /></SelectTrigger><SelectContent><SelectGroup>{servicePriceTypes.map((type) => <SelectItem key={type} value={type}>{t(`sections.services.fields.price.types.${type}`)}</SelectItem>)}</SelectGroup></SelectContent></Select>{values.priceType === "range" ? <div className="flex items-center gap-2">{amountInput("price", t("sections.services.fields.price.lowest"))}<span aria-hidden="true" className="text-muted-foreground">–</span>{amountInput("priceMax", t("sections.services.fields.price.highest"))}</div> : values.priceType === "in_person" ? null : amountInput("price", t("sections.services.fields.price.amount"))}</div>{values.priceType === "in_person" ? null : <div className="flex min-h-9 items-center gap-3"><Switch checked={values.discountEnabled} id={discountId} onCheckedChange={(discountEnabled) => { setValues((current) => ({ ...current, discountEnabled })); if (discountEnabled) requestAnimationFrame(() => discountInputRef.current?.select()); }} /><FieldLabel className="font-normal" htmlFor={discountId}>{t("sections.services.fields.price.discount")}</FieldLabel>{values.discountEnabled ? <InputGroup className="ml-auto w-28"><InputGroupInput aria-invalid={priceInvalid && "error" in price && price.error === "discountInvalid" || undefined} aria-label={t("sections.services.fields.price.discountPercent")} className="tabular-nums" inputMode="decimal" maxLength={6} onChange={(event) => setValues((current) => ({ ...current, discount: event.target.value.replace(/,/gu, ".").replace(/[^\d.]/gu, "").replace(/(?<=\..*)\./gu, "") }))} placeholder="10" ref={discountInputRef} type="text" value={values.discount} /><InputGroupAddon align="inline-end"><InputGroupText>%</InputGroupText></InputGroupAddon></InputGroup> : null}</div>}{discountPreview ? <FieldDescription aria-live="polite" className="tabular-nums">{discountPreview}</FieldDescription> : null}{values.priceType === "in_person" ? <FieldDescription>{t("sections.services.fields.price.inPersonHint")}</FieldDescription> : null}{priceInvalid && "error" in price ? <FieldError id={`${priceId}-error`}>{t(`sections.services.fields.price.errors.${price.error}`)}</FieldError> : null}</Field><Field><FieldContent><FieldLabel htmlFor={descriptionId}>{t("sections.services.fields.content.label")}</FieldLabel></FieldContent><Textarea className="max-h-[40dvh] min-h-40 overflow-y-auto" disabled={Boolean(syncedFrom)} id={descriptionId} onChange={(event) => setValues((current) => ({ ...current, description: event.target.value }))} placeholder={t("sections.services.fields.content.placeholder")} value={values.description} /></Field><Field orientation="horizontal"><FieldContent><FieldLabel htmlFor={activeId}>{t("sections.services.fields.active.label")}</FieldLabel><FieldDescription>{t("sections.services.fields.active.hint")}</FieldDescription></FieldContent><Switch checked={values.active} id={activeId} onCheckedChange={(active) => setValues((current) => ({ ...current, active }))} /></Field></FieldGroup></div><DialogFooter><Button disabled={pending} onClick={() => onOpenChange(false)} type="button" variant="outline">{t("actions.cancel")}</Button><Button disabled={pending} type="submit">{pending ? t("actions.saving") : t(editing ? "actions.save" : "actions.add")}</Button></DialogFooter></form></DialogContent></Dialog>;
}
