import { createTelnyxCarrier, createTelnyxAlertSms } from "../telnyx/telnyxCarrier";
import { createTwilioAlertSms, createTwilioCarrier } from "../twilio/twilioCarrier";
import { createZadarmaCarrier } from "../zadarma/zadarmaCarrier";
import { carrierSellsIn, countryRegistration, numbersCarrierFor, telephonyRoutes, type TelephonyRoutes } from "./config";
import { CARRIER_IDS, isCarrierId, type AlertSmsSender, type AvailablePhoneNumber, type CarrierAdapters, type CarrierId, type LineTypeLookup, type NumberKind, type NumberSearch, type PhoneVerifier } from "./types";

type Env = Record<string, string | undefined>;

/** Number search across carriers: each country goes to the carrier TELEPHONY_NUMBERS names for it. */
export type NumberSearchRouter = {
  listAvailablePhoneNumbers(input: NumberSearch): Promise<AvailablePhoneNumber[]>;
  /** Whether the carrier that sells numbers in this country has credentials. */
  canSearch(countryCode: string): boolean;
};

/**
 * Numbers for a country where the carrier names the number when it takes the
 * order, so the buyer picks a city, not a number. Zadarma sells Serbian
 * landlines this way.
 */
export type NumberOrderRouter = {
  /** Whether the country's carrier assigns the number at order, sells there, and has the country's papers. */
  assignsOnOrder(countryCode: string): boolean;
  /** The cities that take an order in this country and kind. Empty when the country has none. */
  listCities(input: { countryCode: string; kind: NumberKind }): Promise<string[]>;
  /** Live numbers the account holds in the city, from the carrier that assigns numbers at order. */
  listReusable(input: { countryCode: string; kind: NumberKind; city: string }): Promise<Array<{ carrier: CarrierId; providerPhoneId: string; e164: string }>>;
  /** Readies a number from listReusable to give to a business. */
  takeReusable(input: { carrier: CarrierId; providerPhoneId: string }): Promise<void>;
  /** Places and pays for the order, and returns the number the carrier assigned. */
  order(input: { countryCode: string; kind: NumberKind; city: string; label: string }): Promise<{ carrier: CarrierId; providerPhoneId: string; e164: string }>;
};

/**
 * Number search that runs `beforeSearch`, such as a rate limit, once and only
 * after the country's carrier is known to work, so a search the deployment
 * can't run never counts against it.
 */
export function guardedNumberSearch(numbers: NumberSearchRouter, beforeSearch: () => Promise<void>): NumberSearchRouter {
  let checked: Promise<void> | undefined;
  return {
    canSearch: (countryCode) => numbers.canSearch(countryCode),
    listAvailablePhoneNumbers: async (input) => {
      if (!numbers.canSearch(input.countryCode)) throw phoneNumbersUnavailable();
      checked ??= beforeSearch();
      await checked;
      return await numbers.listAvailablePhoneNumbers(input);
    },
  };
}

export type Telephony = {
  routes: TelephonyRoutes;
  /** The carriers with credentials. */
  carriers: Partial<Record<CarrierId, CarrierAdapters>>;
  /**
   * The carrier that owns a number, for operations on it: texting from it,
   * routing, releasing and pricing its calls. A row from before carriers
   * were recorded is Twilio's. A carrier this build doesn't know, such as
   * one a newer build wrote, has no adapters rather than Twilio's.
   */
  forNumber(carrier: string | null | undefined): CarrierAdapters | undefined;
  /** The carrier that sells numbers in this country. */
  numbersCarrier(countryCode: string): CarrierId;
  numbers: NumberSearchRouter;
  /** Ordering by city, for the countries whose carrier assigns the number. */
  assignedNumbers: NumberOrderRouter;
  verifier?: PhoneVerifier;
  lineTypes?: LineTypeLookup;
  /** The shared sender, through the carrier TELEPHONY_ALERT_SMS names. */
  alertSms?: AlertSmsSender;
};

export type TelephonyFactories = {
  [K in CarrierId]: (env: Env) => CarrierAdapters | undefined;
};

const defaultFactories: TelephonyFactories = { twilio: (env) => createTwilioCarrier(env), telnyx: (env) => createTelnyxCarrier(env), zadarma: (env) => createZadarmaCarrier(env) };
// Zadarma sells numbers that take calls only, so it has no shared sender.
const alertFactories: { [K in CarrierId]: (env: Env) => AlertSmsSender | undefined } = { twilio: createTwilioAlertSms, telnyx: createTelnyxAlertSms, zadarma: () => undefined };

/** An error the dashboard and the API answer as 503 phone_numbers_unavailable. */
export function phoneNumbersUnavailable(message = "Phone numbers aren't set up on this deployment."): Error & { status: number; code: string } {
  return Object.assign(new Error(message), { status: 503, code: "phone_numbers_unavailable" });
}

/**
 * Whether a first answer leaves the line unplaced, so the other carrier is
 * asked too. Any carrier can answer nothing or unknown. Telnyx answers "fixed
 * line or mobile" for many US and Canadian mobiles, which reads as unknown.
 * For a +1 number it can also answer "fixed line" for a mobile, since it reads
 * the type of the block the number came from, which a number ported to a
 * mobile carrier keeps. It refuses Canadian numbers outright on an account
 * without Canadian lookups.
 */
function needsSecondLookup(carrier: string, phoneE164: string, lineType: string | null): boolean {
  if (lineType === null || lineType === "unknown") return true;
  return carrier === "telnyx" && lineType === "landline" && phoneE164.startsWith("+1");
}

/**
 * The lookup TELEPHONY_LOOKUP names, asking `fallback` too when its answer
 * leaves the line unplaced (needsSecondLookup) or its request fails. The free
 * trial takes only a line a carrier calls a mobile, so a mobile one carrier
 * misreads would be refused. The fallback's answer wins when it has one, so
 * a line both carriers call fixed or internet stays refused. Without a
 * fallback, or when it fails too, the first answer or error stands.
 */
export function withLineTypeFallback(primary: LineTypeLookup | undefined, fallback: LineTypeLookup | undefined): LineTypeLookup | undefined {
  if (!primary || !fallback) return primary;
  return {
    carrier: primary.carrier,
    lookupLineType: async (phoneE164) => {
      let first: Awaited<ReturnType<LineTypeLookup["lookupLineType"]>>;
      try {
        first = await primary.lookupLineType(phoneE164);
      } catch (error) {
        const second = await fallback.lookupLineType(phoneE164).catch(() => null);
        if (second === null) throw error;
        return second;
      }
      if (!needsSecondLookup(primary.carrier, phoneE164, first)) return first;
      return await fallback.lookupLineType(phoneE164).then((second) => second ?? first, () => first);
    },
  };
}

/**
 * Builds every carrier that has credentials and routes each capability:
 * number operations to the number's carrier, search and purchase by country,
 * and Verify, Lookup and the shared sender by their own settings. Throws on
 * malformed routing settings.
 */
export function createTelephony(env: Env = process.env, factories: Partial<TelephonyFactories> = {}): Telephony {
  const routes = telephonyRoutes(env);
  const carriers: Partial<Record<CarrierId, CarrierAdapters>> = {};
  for (const id of CARRIER_IDS) {
    const adapters = (factories[id] ?? defaultFactories[id])(env);
    if (adapters) carriers[id] = adapters;
  }
  const forNumber = (carrier: string | null | undefined) => {
    const id = carrier ?? "twilio";
    return isCarrierId(id) ? carriers[id] : undefined;
  };
  const numbersCarrier = (countryCode: string) => numbersCarrierFor(routes, countryCode);
  /** Whether the country's carrier sells there and has the country's papers. */
  const sellsWithPapers = (carrier: CarrierId, countryCode: string) =>
    carrierSellsIn(carrier, countryCode) && (countryRegistration(carrier, countryCode, env)?.missing.length ?? 0) === 0;
  /** The country's carrier, when it sells there, has the country's papers, and assigns numbers on order. */
  const assigningCarrier = (countryCode: string): CarrierId | undefined => {
    const carrier = numbersCarrier(countryCode);
    return sellsWithPapers(carrier, countryCode) && carriers[carrier]?.inventory?.orderAssignedPhoneNumber ? carrier : undefined;
  };
  const alertSms = alertFactories[routes.alertSms](env);
  const verifier = carriers[routes.verify]?.verifier;
  // Twilio and Telnyx each check the other's answer when both are configured.
  const lineTypes = withLineTypeFallback(carriers[routes.lookup]?.lineTypes, routes.lookup === "twilio" ? carriers.telnyx?.lineTypes : carriers.twilio?.lineTypes);
  return {
    routes,
    carriers,
    forNumber,
    numbersCarrier,
    numbers: {
      canSearch: (countryCode) => carrierSellsIn(numbersCarrier(countryCode), countryCode) && Boolean(carriers[numbersCarrier(countryCode)]?.inventory),
      listAvailablePhoneNumbers: async (input) => {
        const carrier = numbersCarrier(input.countryCode);
        const inventory = carriers[carrier]?.inventory;
        if (!inventory || !carrierSellsIn(carrier, input.countryCode)) throw phoneNumbersUnavailable();
        return (await inventory.listAvailablePhoneNumbers(input)).map((number) => ({ ...number, carrier }));
      },
    },
    assignedNumbers: {
      assignsOnOrder: (countryCode) => assigningCarrier(countryCode) !== undefined,
      listCities: async ({ countryCode, kind }) => {
        const carrier = assigningCarrier(countryCode);
        return carrier ? await carriers[carrier]!.inventory!.listOrderCities?.({ countryCode, kind }) ?? [] : [];
      },
      listReusable: async ({ countryCode, kind, city }) => {
        const carrier = assigningCarrier(countryCode);
        if (!carrier) return [];
        return (await carriers[carrier]!.inventory!.listReusablePhoneNumbers?.({ countryCode, kind, city }) ?? []).map((number) => ({ carrier, ...number }));
      },
      takeReusable: async ({ carrier, providerPhoneId }) => { await carriers[carrier]?.inventory?.takeReusablePhoneNumber?.({ providerPhoneId }); },
      order: async (input) => {
        const carrier = assigningCarrier(input.countryCode);
        if (!carrier) throw phoneNumbersUnavailable();
        return { carrier, ...(await carriers[carrier]!.inventory!.orderAssignedPhoneNumber!(input)) };
      },
    },
    ...(verifier ? { verifier } : {}),
    ...(lineTypes ? { lineTypes } : {}),
    ...(alertSms ? { alertSms } : {}),
  };
}
