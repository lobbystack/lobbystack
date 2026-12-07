"use client";

import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import { requestJson } from "@/lib/request-json";

type Claim = { id: string; status: string } | null | undefined;

/** The part of GET /api/phone-numbers every reader shares: the business's numbers and the claims still buying one. */
export type BusinessNumbersState = {
  phoneNumbers: Array<{ id: string }>;
  activeClaim?: Claim;
  replacement?: { activeClaim?: Claim };
  extraClaim?: Claim;
};

export const businessNumbersQueryKey = (businessId: string) => ["phone-numbers", businessId] as const;

/** What reads the business's numbers besides the numbers themselves: Getting started, Home's next step, the trial banner and the agents' channels. */
const NUMBER_READERS = ["setup", "activation", "number-trial", "agents"] as const;

function claimRunning(state: BusinessNumbersState | undefined): boolean {
  return Boolean(state?.activeClaim || state?.replacement?.activeClaim || state?.extraClaim);
}

function numbersChanged(before: BusinessNumbersState | undefined, after: BusinessNumbersState): boolean {
  if (!before) return false;
  if (claimRunning(before) && !claimRunning(after)) return true;
  const ids = new Set(before.phoneNumbers.map((number) => number.id));
  return ids.size !== after.phoneNumbers.length || after.phoneNumbers.some((number) => !ids.has(number.id));
}

/** Reads everything that shows the business's numbers again, after a claim, a release or a move. */
export async function invalidateBusinessNumbers(queryClient: QueryClient, businessId: string): Promise<void> {
  await Promise.all([businessNumbersQueryKey(businessId), ["onboarding-primary-number", businessId], ...NUMBER_READERS.map((key) => [key, businessId])].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
}

/**
 * The business's numbers, read the same way on every page that shows them.
 * While a claim buys a number it asks again each second, and once the
 * numbers change, here or after a claim someone left, it refreshes the
 * pages that depend on them, so nobody has to reload to see their number.
 */
export function useBusinessNumbers<T extends BusinessNumbersState>(businessId: string, options: { enabled?: boolean } = {}) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: businessNumbersQueryKey(businessId),
    enabled: Boolean(businessId) && options.enabled !== false,
    refetchInterval: (query) => claimRunning(query.state.data) ? 1000 : false,
    queryFn: async () => {
      const before = queryClient.getQueryData<T>(businessNumbersQueryKey(businessId));
      const after = await requestJson<T>(`/api/phone-numbers?businessId=${encodeURIComponent(businessId)}`);
      if (numbersChanged(before, after)) for (const key of NUMBER_READERS) void queryClient.invalidateQueries({ queryKey: [key, businessId] });
      return after;
    },
  });
}
