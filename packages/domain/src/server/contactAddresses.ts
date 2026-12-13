import { and, eq, inArray } from "drizzle-orm";

import { contactAddresses, type DatabaseTransaction } from "@lobbystack/db";
import { CONTACT_ADDRESS_MAX_LINES, isAddressCountry, type ApiContactAddress, type ApiContactAddressInput } from "@lobbystack/shared";

/** A contact's postal address. Every field may be empty; `lines` holds the street lines in order. */
export type ContactAddress = {
  lines: string[];
  city: string | null;
  region: string | null;
  postalCode: string | null;
  country: string | null;
};

const columns = { contactId: contactAddresses.contactId, streetLines: contactAddresses.streetLines, city: contactAddresses.city, region: contactAddresses.region, postalCode: contactAddresses.postalCode, country: contactAddresses.country };

function text(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Trims every field and drops empty ones. An address with nothing left is
 * null, which removes it. A country that isn't an ISO 3166-1 alpha-2 code
 * throws, with a 400 status.
 */
export function normalizeContactAddress(input: Partial<ContactAddress> | null | undefined): ContactAddress | null {
  if (!input) return null;
  const lines = (input.lines ?? []).map((line) => line.trim()).filter(Boolean);
  if (lines.length > CONTACT_ADDRESS_MAX_LINES) throw Object.assign(new Error(`An address has at most ${CONTACT_ADDRESS_MAX_LINES} street lines.`), { status: 400 });
  const country = text(input.country)?.toUpperCase() ?? null;
  if (country && !isAddressCountry(country)) throw Object.assign(new Error("Use an ISO 3166-1 alpha-2 country code."), { status: 400 });
  const address = { lines, city: text(input.city), region: text(input.region), postalCode: text(input.postalCode), country };
  return address.lines.length || address.city || address.region || address.postalCode || address.country ? address : null;
}

export function sameContactAddress(left: ContactAddress | null, right: ContactAddress | null): boolean {
  if (!left || !right) return left === right;
  return left.lines.join("\n") === right.lines.join("\n") && left.city === right.city && left.region === right.region && left.postalCode === right.postalCode && left.country === right.country;
}

function fromRow(row: { streetLines: string[]; city: string | null; region: string | null; postalCode: string | null; country: string | null }): ContactAddress {
  return { lines: row.streetLines, city: row.city, region: row.region, postalCode: row.postalCode, country: row.country };
}

/** The primary address of each of these contacts that has one. */
export async function loadContactAddressesInTransaction(tx: DatabaseTransaction, input: { businessId: string; contactIds: readonly string[] }): Promise<Map<string, ContactAddress>> {
  if (!input.contactIds.length) return new Map();
  const rows = await tx.select(columns).from(contactAddresses).where(and(eq(contactAddresses.businessId, input.businessId), inArray(contactAddresses.contactId, [...input.contactIds]), eq(contactAddresses.isPrimary, true)));
  return new Map(rows.map((row) => [row.contactId, fromRow(row)]));
}

export async function loadContactAddressInTransaction(tx: DatabaseTransaction, input: { businessId: string; contactId: string }): Promise<ContactAddress | null> {
  return (await loadContactAddressesInTransaction(tx, { businessId: input.businessId, contactIds: [input.contactId] })).get(input.contactId) ?? null;
}

/**
 * Replaces a contact's primary address, or removes it when the address is
 * null. The caller has checked that the contact is the business's. Returns
 * whether anything changed.
 */
export async function saveContactAddressInTransaction(tx: DatabaseTransaction, input: { businessId: string; contactId: string; address: ContactAddress | null }): Promise<boolean> {
  const current = await loadContactAddressInTransaction(tx, input);
  if (sameContactAddress(current, input.address)) return false;
  const where = and(eq(contactAddresses.businessId, input.businessId), eq(contactAddresses.contactId, input.contactId), eq(contactAddresses.isPrimary, true));
  if (!input.address) {
    await tx.delete(contactAddresses).where(where);
    return true;
  }
  const values = { streetLines: input.address.lines, city: input.address.city, region: input.address.region, postalCode: input.address.postalCode, country: input.address.country };
  if (current) await tx.update(contactAddresses).set({ ...values, updatedAt: new Date() }).where(where);
  else await tx.insert(contactAddresses).values({ businessId: input.businessId, contactId: input.contactId, isPrimary: true, ...values });
  return true;
}

/** The v1 API's address, from what a request sent. */
export function contactAddressFromApi(input: ApiContactAddressInput | null): ContactAddress | null {
  if (!input) return null;
  return normalizeContactAddress({ lines: input.lines ?? [], city: input.city ?? null, region: input.region ?? null, postalCode: input.postal_code ?? null, country: input.country ?? null });
}

export function serializeContactAddress(address: ContactAddress | null | undefined): ApiContactAddress | null {
  return address ? { lines: address.lines, city: address.city, region: address.region, postal_code: address.postalCode, country: address.country } : null;
}
