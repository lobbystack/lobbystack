"use client";

import { errorCode } from "@lobbystack/shared";
import { requestJson } from "@/lib/request-json";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useActiveBusiness } from "@/hooks/use-active-business";
import { subscribeRealtimeQuery } from "@/lib/realtime-query";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  flexRender,
  useTable,
  type ColumnDef,
  type PaginationState,
} from "@tanstack/react-table";
import { Ellipsis, Pencil, ShieldBan, ShieldCheck, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { keepPreviousForBusiness } from "@/lib/keep-previous-for-business";

import { ConfirmActionDialog } from "@/components/confirm-action-dialog";
import { EditContactDialog } from "@/components/edit-contact-dialog";
import { NewContactButton } from "@/components/new-contact-dialog";
import { DataTablePagination, paginationFeatures, useDataTablePaginationLabels } from "@/components/data-table/pagination";
import { TableSearch } from "@/components/data-table/table-search";
import { PageHeader } from "@/components/page-header";
import { ContactRowsSkeleton, DataTablePaginationSkeleton, TableSearchSkeleton } from "@/components/loading-skeletons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Table, TableActionsColumn, TableBody, TableCard, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ContactChannelIcons } from "@/components/contact-channel-icons";
import { getChannelLabel, getContactChannels, getContactDisplayName, getContactSecondaryDetails } from "@/lib/contact-display";
import { formatDateTime } from "@/lib/locale";
import { cn } from "@/lib/utils";
import { useTelemetry } from "@/components/product-analytics";
import { Status } from "@/components/ui/status";
import { CONTACT_STATUS_VARIANTS } from "@/lib/status-variants";

type Contact = {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  channels?: string[];
  operatorBlockedAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastInteractionAt?: string;
  callCount: number;
  messageCount: number;
  appointmentCount: number;
};
type PendingBlock = { contact: Contact; nextBlocked: boolean };

export function LiveContactsSurface() {
  const { i18n, t } = useTranslation("contacts");
  const { t: tCommon } = useTranslation("common");
  const paginationLabels = useDataTablePaginationLabels("contacts");
  const router = useRouter();
  const telemetry = useTelemetry();
  const queryClient = useQueryClient();
  const [pagination, setPagination] = useState<PaginationState>({ pageIndex: 0, pageSize: 10 });
  const [search, setSearch] = useState("");
  const query = useDebouncedValue(search.trim());
  const [pendingBlock, setPendingBlock] = useState<PendingBlock | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Contact | null>(null);
  const [editing, setEditing] = useState<Contact | null>(null);
  const { businesses, business } = useActiveBusiness();
  const contacts = useQuery({
    queryKey: ["contacts", business?.businessId, pagination.pageIndex, pagination.pageSize, query],
    queryFn: () => requestJson<{ contacts: Contact[]; pagination: { total: number } }>(`/api/contacts?businessId=${encodeURIComponent(business!.businessId)}&limit=${pagination.pageSize}&offset=${pagination.pageIndex * pagination.pageSize}${query ? `&search=${encodeURIComponent(query)}` : ""}`),
    enabled: Boolean(business),
    // Keep the current rows on screen while the next page loads.
    placeholderData: keepPreviousForBusiness(business?.businessId),
  });
  const updateBlock = useMutation({
    mutationFn: ({ contact, nextBlocked }: PendingBlock) => requestJson(`/api/contacts/${encodeURIComponent(contact.id)}?businessId=${encodeURIComponent(business!.businessId)}`, { method: "PATCH", body: JSON.stringify({ smsBlocked: nextBlocked }) }),
    onError: () => toast.error(t("table.actions.updateFailed")),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["contacts", business?.businessId] }),
  });
  const remove = useMutation({
    onError: (error) => toast.error(errorCode(error) === "contact_has_activity" ? t("table.actions.deleteBlockedHasActivity") : error instanceof Error ? error.message : t("table.actions.deleteFailed")),
    mutationFn: (contact: Contact) => requestJson(`/api/contacts/${encodeURIComponent(contact.id)}?businessId=${encodeURIComponent(business!.businessId)}`, { method: "DELETE" }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["contacts", business?.businessId] }),
  });

  useEffect(() => {
    if (!business?.businessId) return;
    return subscribeRealtimeQuery(queryClient, business?.businessId, ["contacts", business?.businessId], ["call.completed", "message.upserted", "conversation.updated"]);
  }, [business?.businessId, queryClient]);

  const loading = businesses.isLoading || contacts.isLoading;
  const rows = contacts.data?.contacts ?? [];
  const total = contacts.data?.pagination.total ?? 0;
  const canMutate = business ? ["business_owner", "business_admin"].includes(business.role) : false;

  useEffect(() => {
    if (!contacts.data) return;
    setPagination((current) => {
      const finalPage = Math.max(0, Math.ceil(total / current.pageSize) - 1);
      return current.pageIndex > finalPage ? { ...current, pageIndex: finalPage } : current;
    });
  }, [total, contacts.data]);

  const columns = useMemo<Array<ColumnDef<typeof paginationFeatures, Contact>>>(() => [
    {
      id: "contact",
      accessorFn: (contact) => getContactDisplayName(contact, i18n.language, t),
      header: () => t("table.contact"),
      cell: ({ row }) => {
        const details = getContactSecondaryDetails(row.original, i18n.language);
        return <div className="flex min-w-0 flex-col gap-1"><div className="flex min-w-0 items-center gap-2"><span className="ph-mask truncate type-item-title">{getContactDisplayName(row.original, i18n.language, t)}</span>{row.original.operatorBlockedAt ? <Status variant={CONTACT_STATUS_VARIANTS.blocked}>{t("table.status.blocked")}</Status> : null}</div>{details.length ? <div className="ph-no-capture flex min-w-0 flex-col">{details.map((detail) => <span className="truncate type-body-muted" key={detail} title={detail}>{detail}</span>)}</div> : null}</div>;
      },
    },
    {
      id: "channels",
      accessorFn: (contact) => getContactChannels(contact.channels).map((channel) => getChannelLabel(channel, t)).join(" "),
      header: () => t("table.channels"),
      cell: ({ row }) => <ContactChannelIcons channels={row.original.channels} />,
    },
    {
      id: "activity",
      accessorFn: (contact) => `${contact.messageCount} ${contact.callCount}`,
      header: () => t("table.activity"),
      cell: ({ row }) => <div className="flex min-w-0 flex-wrap gap-2 type-body"><Badge variant="secondary">{t("table.messages", { count: row.original.messageCount })}</Badge><Badge variant="secondary">{t("table.calls", { count: row.original.callCount })}</Badge></div>,
    },
    {
      id: "appointments",
      accessorKey: "appointmentCount",
      header: () => <span className="block text-center">{t("table.appointments")}</span>,
      cell: ({ row }) => <span className="block text-center">{row.original.appointmentCount}</span>,
    },
    {
      id: "lastInteraction",
      accessorKey: "lastInteractionAt",
      header: () => <span className="block text-right">{t("table.lastInteraction")}</span>,
      cell: ({ row }) => <span className="block truncate text-right type-body-muted">{formatDateTime(row.original.lastInteractionAt ?? row.original.updatedAt, i18n.language, { dateStyle: "medium", timeStyle: "short" })}</span>,
    },
    {
      id: "actions",
      header: () => null,
      cell: ({ row }) => (
        <div className="flex justify-end" data-slot="data-table-row-actions"><DropdownMenu>
          <DropdownMenuTrigger render={<Button aria-label={t("table.actions.moreOptions")} size="icon-sm" variant="ghost" />}><Ellipsis /></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem disabled={!canMutate} onClick={() => setEditing(row.original)}><Pencil />{t("table.actions.editContact")}</DropdownMenuItem>
            <DropdownMenuItem disabled={!canMutate} onClick={() => setPendingBlock({ contact: row.original, nextBlocked: !row.original.operatorBlockedAt })}>{row.original.operatorBlockedAt ? <ShieldCheck /> : <ShieldBan />}{row.original.operatorBlockedAt ? t("table.actions.unblockContact") : t("table.actions.blockContact")}</DropdownMenuItem>
            <DropdownMenuItem disabled={!canMutate} onClick={() => setPendingDelete(row.original)} variant="destructive"><Trash2 />{t("table.actions.deleteContact")}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu></div>
      ),
    },
  ], [canMutate, i18n.language, t]);

  // An empty table drops its minimum width, so its message stays centered instead of scrolling sideways; below the lg breakpoint, where the sidebar leaves too little room for its headers, it hides them too.
  const hasRows = loading || rows.length > 0;
  const table = useTable({ features: paginationFeatures, columns, data: rows, manualPagination: true, rowCount: total, onPaginationChange: setPagination, state: { pagination } });

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader actions={business ? <NewContactButton businessId={business.businessId} canCreate={canMutate} /> : null} title={t("page.title")} />
      {loading ? <TableSearchSkeleton /> : <TableSearch label={tCommon("tableSearch.contacts")} onValueChange={(value) => { setSearch(value); setPagination((current) => ({ ...current, pageIndex: 0 })); }} value={search} />}
      <TableCard>
        <Table className={cn("w-full table-fixed", hasRows && "min-w-[52rem]")}>
          <colgroup><col className="w-[45%]" /><col className="w-[20%]" /><col className="w-[35%]" /><col className="w-36" /><col className="w-48" /><TableActionsColumn /></colgroup>
          <TableHeader empty={!hasRows}>{table.getHeaderGroups().map((group) => <TableRow key={group.id}>{group.headers.map((header) => <TableHead className={cn(header.column.id === "lastInteraction" || header.column.id === "actions" ? "text-right" : header.column.id === "contact" ? "min-w-[12rem]" : header.column.id === "channels" ? "min-w-[8rem]" : header.column.id === "activity" ? "min-w-[10rem]" : header.column.id === "appointments" ? "min-w-[7rem] text-center" : undefined, !hasRows && "min-w-0")} key={header.id}>{header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}</TableHead>)}</TableRow>)}</TableHeader>
          <TableBody aria-busy={loading || undefined}>
            {loading ? <ContactRowsSkeleton rows={Math.min(pagination.pageSize, 10)} /> : null}
            {loading ? null : table.getRowModel().rows.map((row) => <TableRow className="cursor-pointer" key={row.id} onClick={() => { if (business) telemetry.track("web.contacts.contact_opened", { businessId: business.businessId, contactId: row.original.id }); router.push(`/contacts/${row.original.id}`); }}>{row.getAllCells().map((cell) => <TableCell className={cell.column.id === "lastInteraction" ? "min-w-[11rem] max-w-0 whitespace-nowrap text-right" : cell.column.id === "actions" ? "w-16 text-right" : cell.column.id === "contact" ? "min-w-[12rem]" : cell.column.id === "channels" ? "min-w-[8rem]" : cell.column.id === "activity" ? "min-w-[10rem]" : cell.column.id === "appointments" ? "min-w-[7rem] text-center" : undefined} key={cell.id} onClick={cell.column.id === "actions" ? (event) => event.stopPropagation() : undefined}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>)}</TableRow>)}
            {!loading && table.getRowModel().rows.length === 0 ? <TableRow><TableCell className="h-24 text-center whitespace-normal text-muted-foreground" colSpan={6}>{query ? tCommon("tableSearch.noResults", { query }) : t("table.empty")}</TableCell></TableRow> : null}
          </TableBody>
        </Table>
      </TableCard>
      {loading ? <DataTablePaginationSkeleton rowsPerPage={paginationLabels.rowsPerPage} /> : <DataTablePagination labels={paginationLabels} table={table} />}
      {business ? <EditContactDialog businessId={business.businessId} contact={editing} onOpenChange={(open) => { if (!open) setEditing(null); }} /> : null}
      <ConfirmActionDialog pendingLabel={t(pendingBlock?.nextBlocked ? "common:pending.blocking" : "common:pending.unblocking")}
        cancelLabel={t("table.actions.blockCancel")}
        confirmLabel={pendingBlock?.nextBlocked ? t("table.actions.blockConfirm") : t("table.actions.unblockConfirm")}
        confirmVariant={pendingBlock?.nextBlocked ? "destructive" : "default"}
        description={pendingBlock?.nextBlocked ? t("table.actions.blockDescription") : undefined}
        onConfirm={async () => { if (pendingBlock) await updateBlock.mutateAsync(pendingBlock); }}
        onOpenChange={(open) => { if (!open && !updateBlock.isPending) setPendingBlock(null); }}
        open={Boolean(pendingBlock)}
        pending={updateBlock.isPending}
        title={pendingBlock?.nextBlocked ? t("table.actions.blockTitle") : t("table.actions.unblockTitle")}
      />
      <ConfirmActionDialog pendingLabel={t("common:pending.deleting")} confirmVariant="destructive" cancelLabel={t("table.actions.deleteCancel")} confirmLabel={t("table.actions.deleteConfirm")} description={t("table.actions.deleteDescription")} onConfirm={async () => { if (pendingDelete) await remove.mutateAsync(pendingDelete); }} onOpenChange={(open) => { if (!open && !remove.isPending) setPendingDelete(null); }} open={Boolean(pendingDelete)} pending={remove.isPending} title={t("table.actions.deleteTitle")} />
    </div>
  );
}
