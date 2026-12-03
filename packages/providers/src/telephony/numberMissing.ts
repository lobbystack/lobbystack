import { isCarrierNumberMissingError, type CarrierId } from "./types";

/** How long a confirmed account stays confirmed in this process. */
export const CARRIER_ACCOUNT_CONFIRMATION_TTL_MS = 5 * 60_000;

/**
 * A carrier answered 404 for a number, but the account behind the configured
 * credentials didn't answer for a resource the deployment depends on either,
 * so the 404 may come from another account's credentials. The number must
 * stay as it is.
 */
export class CarrierAccountUnconfirmedError extends Error {
  readonly carrier: CarrierId;
  readonly providerPhoneId: string;
  constructor(carrier: CarrierId, providerPhoneId: string, resource: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`${carrier} has no number ${providerPhoneId}, but ${resource} didn't answer on the same credentials either (${reason}). The number is left as it is. Check this deployment's ${carrier} credentials.`, { cause });
    this.name = "CarrierAccountUnconfirmedError";
    this.carrier = carrier;
    this.providerPhoneId = providerPhoneId;
  }
}

/**
 * Wraps calls that may throw CarrierNumberMissingError. Before the error
 * reaches the caller, `confirm` fetches a resource the deployment depends on,
 * such as the SIP trunk, with the same credentials. Credentials from another
 * account, such as a staging key in production, answer 404 for every number,
 * and the confirmation catches that: when it fails, the call throws
 * CarrierAccountUnconfirmedError instead, which no caller treats as a released
 * number. A successful confirmation is reused for `ttlMs`; a failed one is
 * never cached.
 */
export function guardNumberMissing(
  carrier: CarrierId,
  account: { resource: string; confirm: () => Promise<void> },
  options: { ttlMs?: number; now?: () => number } = {},
): <T>(call: () => Promise<T>) => Promise<T> {
  const ttlMs = options.ttlMs ?? CARRIER_ACCOUNT_CONFIRMATION_TTL_MS;
  const now = options.now ?? Date.now;
  let confirmedAt: number | undefined;
  return async (call) => {
    try {
      return await call();
    } catch (error) {
      if (!isCarrierNumberMissingError(error)) throw error;
      if (confirmedAt === undefined || now() - confirmedAt >= ttlMs) {
        try {
          await account.confirm();
        } catch (confirmError) {
          throw new CarrierAccountUnconfirmedError(carrier, error.providerPhoneId, account.resource, confirmError);
        }
        confirmedAt = now();
      }
      throw error;
    }
  };
}
