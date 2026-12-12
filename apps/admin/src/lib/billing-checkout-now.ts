import { openBillingCheckoutNow, type DomainContext } from "@lobbystack/domain";
import { PolarBillingProvider } from "@lobbystack/providers";

/**
 * How long the checkout request waits on Polar before the page waits on the
 * worker instead. Polar usually answers in under a second.
 */
export const CHECKOUT_IN_REQUEST_TIMEOUT_MS = 4_000;

/**
 * The plan checkout's Polar URL, created in this request, or null when Polar
 * isn't configured here, didn't answer in time, or another run holds the
 * request. A null leaves the request to the worker, and the page polls it.
 */
export async function openCheckoutInRequest(domain: DomainContext, input: { userId: string; businessId: string; requestId: string; origin: string }): Promise<string | null> {
  const token = process.env.POLAR_ACCESS_TOKEN;
  const organizationId = process.env.POLAR_ORGANIZATION_ID;
  if (!token || !organizationId) return null;
  const provider = new PolarBillingProvider({ accessToken: token, organizationId, ...(process.env.POLAR_API_BASE_URL ? { baseUrl: process.env.POLAR_API_BASE_URL } : {}) });
  try {
    return await openBillingCheckoutNow(domain, { ...input, appUrl: process.env.APP_BASE_URL ?? input.origin }, async ({ target, billingInterval, ...request }) => {
      const key = `POLAR_${target.toUpperCase()}_${billingInterval.toUpperCase()}_PRODUCT_ID`;
      const productId = process.env[key];
      if (!productId) throw new Error(`${key} is required for checkout.`);
      return await provider.createCheckout({ productId, ...request, timeoutMs: CHECKOUT_IN_REQUEST_TIMEOUT_MS });
    });
  } catch (error) {
    // The request exists and its job is queued, so the page can still wait on the worker.
    console.error("[billing-checkout] checkout not opened in the request", error instanceof Error ? error.message : error);
    return null;
  }
}
