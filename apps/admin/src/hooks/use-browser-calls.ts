"use client";

import { useQuery } from "@tanstack/react-query";

import { requestJson } from "@/lib/request-json";

/**
 * Whether this browser can start a test call for the business. `undefined`
 * until the answer arrives. A failed check shows the call, which the server
 * still decides.
 */
export function useBrowserCalls(businessId: string | undefined): boolean | undefined {
  const availability = useQuery({
    queryKey: ["browser-calls", businessId],
    enabled: Boolean(businessId),
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: () => requestJson<{ available: boolean }>(`/api/voice/live/availability?businessId=${encodeURIComponent(businessId!)}`),
  });
  if (availability.isError) return true;
  return availability.data?.available;
}
