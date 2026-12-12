import type { NumberRegistrar } from "./numberRegistration";

/**
 * The carriers LobbyStack can buy numbers from, text through and take calls
 * on. Adding one means a new adapter that implements the capabilities below,
 * plus its id here. TELEPHONY_NUMBERS names the one carrier each country's
 * numbers come from, and Twilio sells the rest.
 */
export const CARRIER_IDS = ["twilio", "telnyx", "zadarma"] as const;
export type CarrierId = (typeof CARRIER_IDS)[number];

export function isCarrierId(value: unknown): value is CarrierId {
  return typeof value === "string" && (CARRIER_IDS as readonly string[]).includes(value);
}

/**
 * The carriers that forward a call the agent refuses to a number
 * stored on the carrier (see NumberRouting.forwardsRefusedCalls). Domain code
 * reads it to know which numbers to re-route when that number changes.
 */
export const CARRIERS_FORWARDING_REFUSED_CALLS: readonly CarrierId[] = ["telnyx"];

/**
 * The carriers that can ring a staff phone before handing the call to
 * GPT-Live. Telnyx waits on the open questions in docs/specs/staff-answers-first.md.
 */
export const CARRIERS_WITH_STAFF_FIRST: readonly CarrierId[] = ["twilio"];

export type NumberKind = "local" | "mobile" | "toll_free";

export type NumberSearch = {
  countryCode: string;
  kind: NumberKind;
  areaCode?: string;
  city?: string;
  regionCode?: string;
  postalCode?: string;
  /** Only numbers that also text. */
  sms?: boolean;
  limit: number;
};

export type AvailablePhoneNumber = {
  phoneE164: string;
  locality?: string;
  region?: string;
  countryCode: string;
  capabilities: { sms: boolean; voice: boolean };
  /** The carrier that sells it, set by the registry's country routing. */
  carrier?: CarrierId;
};

export type OwnedPhoneNumber = { providerPhoneId: string; e164: string; friendlyName?: string };

/**
 * Every number on the carrier account. `reportedTotal` is the count the
 * carrier reported alongside the pages, or null when it reports none.
 */
export type OwnedNumberList = { numbers: Array<{ providerPhoneId: string; e164: string }>; reportedTotal: number | null };

/** Searching, buying and releasing numbers. Each adapter applies its own regulatory documents and webhooks. */
export interface NumberInventory {
  readonly carrier: CarrierId;
  /** How long an order may stay pending before the claim fails, when the carrier takes longer than the worker's default. */
  readonly orderMaxWaitMs?: number;
  listAvailablePhoneNumbers(input: NumberSearch): Promise<AvailablePhoneNumber[]>;
  /** What the carrier charges each month for a number of this kind in this country, in US cents. */
  getPhoneNumberMonthlyPrice(input: { countryCode: string; kind: NumberKind }): Promise<{ monthlyCents: number }>;
  /**
   * The number if the account has it and it is live. With `includePending`, one the carrier is still checking or
   * waiting to be paid for counts too, which is how a number nobody can use but the account is billed for is found.
   */
  findOwnedPhoneNumber(input: { e164: string; includePending?: boolean }): Promise<OwnedPhoneNumber | null>;
  /**
   * Every number on the account, read through all its pages. Throws when a
   * page fails or the pages don't add up, and never returns part of the list.
   */
  listOwnedPhoneNumbers(): Promise<OwnedNumberList>;
  /**
   * Fetches the resource that confirms the credentials belong to this
   * deployment's account, the one guardNumberMissing checks before a 404
   * counts. Throws when it doesn't answer.
   */
  confirmAccount(): Promise<void>;
  /** Buys the number with the carrier's messaging webhooks and, where the country needs them, its regulatory documents. */
  /**
   * Throws NumberOrderPendingError when the carrier is still working on the
   * order; passing its `orderId` back as `pendingOrderId` checks that order
   * instead of placing another.
   */
  purchasePhoneNumber(input: { e164: string; countryCode: string; kind: NumberKind; label: string; pendingOrderId?: string; registration?: PurchaseRegistration }): Promise<{ providerPhoneId: string; e164: string; smsUrl?: string; carrierConnectionId?: string }>;
  /** Throws CarrierNumberMissingError when the carrier no longer has the number. */
  releasePhoneNumber(input: { providerPhoneId: string }): Promise<void>;
  /** The cities a number can be ordered in, for a carrier that has orderAssignedPhoneNumber. */
  listOrderCities?(input: { countryCode: string; kind: NumberKind }): Promise<string[]>;
  /**
   * Live numbers the account already holds in this city, for a carrier that has orderAssignedPhoneNumber. The caller
   * decides which of them no business uses, so a number that was let go can be given out again instead of buying one.
   */
  listReusablePhoneNumbers?(input: { countryCode: string; kind: NumberKind; city?: string | undefined }): Promise<Array<{ providerPhoneId: string; e164: string }>>;
  /** Makes an owned number ready to give to a business again, such as turning its renewal back on after a release turned it off. */
  takeReusablePhoneNumber?(input: { providerPhoneId: string }): Promise<void>;
  /**
   * For a carrier that names the number when it takes the order, so the buyer can't pick one from a list. Orders a
   * number in the city and returns the one the carrier gave. The order is placed and paid when this returns, even if
   * the carrier hasn't activated the number: purchasePhoneNumber on the returned number reports when it has.
   */
  orderAssignedPhoneNumber?(input: { countryCode: string; kind: NumberKind; city?: string | undefined; label: string }): Promise<{ providerPhoneId: string; e164: string }>;
  /** Whether a purchase failed because the number is no longer for sale. */
  isNumberUnavailableError(error: unknown): boolean;
}

/**
 * A carrier that couldn't take a request the dashboard made, such as an account that can't pay or a service that is
 * down. Its message names no carrier and says nothing about why, so it is safe to show an owner. The carrier's own
 * words stay in `cause` and in the server log, for whoever runs the deployment.
 */
export class NumberCarrierUnavailableError extends Error {
  readonly status = 503;
  readonly code = "number_carrier_unavailable";
  constructor(options: { cause?: unknown } = {}) {
    super("We can't set up a number right now. Please try again later.", options);
    this.name = "NumberCarrierUnavailableError";
  }
}

/**
 * The business's own approved registration, which a purchase in a country
 * that needs one goes under instead of the deployment's: a Twilio bundle and
 * its address, or a Telnyx requirement group.
 */
export type PurchaseRegistration = { registrationId: string; addressId?: string | undefined };

/** A number order the carrier accepted but hadn't finished when the purchase stopped waiting. */
export class NumberOrderPendingError extends Error {
  readonly orderId: string;
  constructor(message: string, orderId: string) {
    super(message);
    this.name = "NumberOrderPendingError";
    this.orderId = orderId;
  }
}

/**
 * The carrier has no number with this id, such as one released at the
 * carrier by hand. Thrown only by calls on the number itself, never by a
 * missing trunk, connection or other resource. The adapters throw it only
 * after the account answered for a resource the deployment depends on (see
 * guardNumberMissing), so a 404 from another account's credentials never
 * reaches callers as this error.
 */
export class CarrierNumberMissingError extends Error {
  readonly carrier: CarrierId;
  readonly providerPhoneId: string;
  constructor(carrier: CarrierId, providerPhoneId: string, cause?: unknown) {
    super(`${carrier} has no number ${providerPhoneId}.`, cause === undefined ? undefined : { cause });
    this.name = "CarrierNumberMissingError";
    this.carrier = carrier;
    this.providerPhoneId = providerPhoneId;
  }
}

export function isCarrierNumberMissingError(error: unknown): error is CarrierNumberMissingError {
  return error instanceof CarrierNumberMissingError || (error instanceof Error && error.name === "CarrierNumberMissingError");
}

/**
 * receptionist: calls go to GPT-Live over SIP. fallback: the carrier asks our
 * voice webhook, which forwards or rejects. staff_first: the carrier asks our
 * staff-first webhook, which rings the staff phone and then dials GPT-Live.
 * Only CARRIERS_WITH_STAFF_FIRST take it.
 */
export type NumberRoutingMode = "receptionist" | "fallback" | "staff_first";

export interface NumberRouting {
  readonly carrier: CarrierId;
  /** What's missing before a number can reach the agent, such as the SIP trunk; undefined when nothing is. Checked before a purchase. */
  missingSetup(): string | undefined;
  /**
   * Whether the carrier forwards a call the agent refuses to a number
   * stored on the carrier, rather than asking our voice webhook. Such a
   * carrier needs `refusedCallsForwardTo` each time the number is routed.
   */
  readonly forwardsRefusedCalls: boolean;
  /**
   * Points the number's calls at the agent or the fallback webhook.
   * Returns where they now go, as the number's voice target. Throws when the
   * carrier's SIP path isn't configured. `refusedCallsForwardTo` is where a
   * call the agent refuses goes, or null to let it fail.
   * `carrierConnectionId` is the connection only this number uses, for a
   * carrier whose calls name it instead of the dialled number. Throws
   * CarrierNumberMissingError when the carrier no longer has the number.
   */
  routeNumber(input: { providerPhoneId: string; mode: NumberRoutingMode; refusedCallsForwardTo?: string | null; carrierConnectionId?: string | null | undefined }): Promise<{ target: string; carrierConnectionId?: string }>;
}

/** The rows a status callback updates, carried in its URL. */
export type SmsStatusCallbackIds = { messageId?: string; notificationId?: string; operatorDeliveryId?: string };

export type MessagePricing = {
  providerUpdatedAt?: string;
  providerPrice?: number;
  providerPriceUnit?: string;
  providerCostUsd?: number;
  providerNumSegments?: number;
};

export interface SmsSender {
  readonly carrier: CarrierId;
  sendSms(input: { to: string; from: string; body: string; statusCallback?: string }): Promise<{ providerMessageId: string }>;
  /** The status callback for one text, or undefined when the deployment has none and the estimate is final. */
  statusCallbackUrl(ids: SmsStatusCallbackIds): string | undefined;
  getMessagePricing(input: { providerMessageId: string }): Promise<MessagePricing>;
  /** The carrier's error code when a send failed in a way a retry can't fix, such as an opted-out or invalid destination. */
  permanentErrorCode(error: unknown): number | string | undefined;
}

/** The shared sender: one fixed number that texts for every cloud business. */
export type AlertSmsSender = SmsSender & { from: string };

export interface PhoneVerifier {
  readonly carrier: CarrierId;
  sendCode(input: { to: string; locale?: string }): Promise<{ sid: string }>;
  /** "approved" when the code matches; anything else means it doesn't. */
  checkCode(input: { to: string; code: string }): Promise<string>;
}

/**
 * Line types in the vocabulary the onboarding phone step checks: Twilio
 * Lookup's names, which other adapters map onto.
 */
export type LineType = "mobile" | "landline" | "fixedVoip" | "nonFixedVoip" | "personal" | "tollFree" | "premium" | "sharedCost" | "uan" | "voicemail" | "pager" | "unknown";

export interface LineTypeLookup {
  readonly carrier: CarrierId;
  /** The line type, or null when the carrier doesn't know. */
  lookupLineType(phoneE164: string): Promise<LineType | string | null>;
}

export type CallPricing = {
  providerUpdatedAt?: string;
  providerPrice?: number;
  providerPriceUnit?: string;
  providerCostUsd?: number;
};

export interface CallCostLookup {
  readonly carrier: CarrierId;
  /**
   * Finds the carrier's leg of a GPT-Live phone call, by caller and start
   * time, and its price. `dialled` holds the business's numbers. Undefined
   * while the carrier has no record of it yet. Absent when the carrier can't
   * tell which call was ours.
   */
  findLiveCallCost?(input: { from: string; dialled?: string[]; near: Date }): Promise<({ providerCallId: string } & CallPricing) | undefined>;
  /** The price of a call the carrier names by its own id, with every leg it dialled. */
  getCallPricing?(input: { providerCallId: string }): Promise<CallPricing>;
}

/**
 * What a transfer cap found. `not_ours`: the carrier call isn't a trunk call on
 * one of the business's numbers, so nothing was touched. `ended` lists the legs
 * just ended; `waitUntil`, when a leg hasn't run `maxMs` yet, is when it will.
 */
export type TransferredLegsResult = { status: "not_ours" } | { status: "checked"; ended: string[]; waitUntil?: Date };

export interface TransferredCallLimiter {
  readonly carrier: CarrierId;
  /**
   * Ends each leg a transfer started from the carrier call `parentCallId` once
   * it has run `maxMs`. Only legs on the deployment's trunk and on one of
   * `providerPhoneIds`, the business's own numbers, are touched. Safe to repeat.
   */
  endTransferredLegs(input: { parentCallId: string; providerPhoneIds: string[]; maxMs: number; now?: Date }): Promise<TransferredLegsResult>;
}

/** What one carrier offers. A carrier without credentials for a capability leaves it out. */
export type CarrierAdapters = {
  carrier: CarrierId;
  inventory?: NumberInventory;
  routing?: NumberRouting;
  sms?: SmsSender;
  verifier?: PhoneVerifier;
  lineTypes?: LineTypeLookup;
  callCost?: CallCostLookup;
  transferredCalls?: TransferredCallLimiter;
  registrar?: NumberRegistrar;
};
