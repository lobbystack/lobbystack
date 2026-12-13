import "server-only";

import { randomUUID } from "node:crypto";

import { isNumberCountry, type NumberSelection } from "@lobbystack/domain";

import { requestBrowserTimezone } from "./browser-timezone";
import { requestTrialDeviceHash } from "./trial-device";
import { trustedClientCountry } from "./trusted-client-ip";

const KINDS = new Set<NumberSelection["kind"]>(["local", "mobile", "toll_free"]);
const MAX_CITY_LENGTH = 80;

export type CityOrderSelection = Pick<NumberSelection, "countryCode" | "city"> & { kind?: NumberSelection["kind"] };

/**
 * Reads the selection a city order sends: a country with numbers, a city name, and a number kind when it names one.
 * Returns an error message for a body the three order routes refuse with 400.
 */
export function parseCityOrderSelection(value: unknown): { selection: CityOrderSelection } | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "selection is required." };
  const input = value as Record<string, unknown>;
  const countryCode = typeof input.countryCode === "string" ? input.countryCode.trim().toUpperCase() : "";
  if (!isNumberCountry(countryCode)) return { error: "selection.countryCode must be a country with phone numbers." };
  const city = typeof input.city === "string" ? input.city.trim() : "";
  if (!city || city.length > MAX_CITY_LENGTH) return { error: "selection.city must be one of the listed cities." };
  if (input.kind !== undefined && !KINDS.has(input.kind as NumberSelection["kind"])) return { error: "selection.kind must be local, mobile or toll_free." };
  return { selection: { countryCode, city, ...(input.kind === undefined ? {} : { kind: input.kind as NumberSelection["kind"] }) } };
}

/** The request details every city order passes to the domain: the idempotency key and where the request came from. */
export function cityOrderContext(request: Request, idempotencyKey: unknown) {
  return {
    idempotencyKey: typeof idempotencyKey === "string" && idempotencyKey ? idempotencyKey : randomUUID(),
    ipCountry: trustedClientCountry(request),
    browserTimezone: requestBrowserTimezone(request),
    deviceHash: requestTrialDeviceHash(request),
  };
}
