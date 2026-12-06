import { MutationCache, QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

/**
 * The dashboard's query client. A failed action must never end silently:
 * mutations that report their own failure set onError or meta.inlineError and
 * skip the generic toast with `unexpectedError`.
 */
export function createQueryClient(unexpectedError: () => string): QueryClient {
  return new QueryClient({
    mutationCache: new MutationCache({ onError: (_error, _variables, _context, mutation) => { if (!mutation.options.onError && !mutation.meta?.inlineError) toast.error(unexpectedError()); } }),
    defaultOptions: { queries: { staleTime: 10_000, refetchOnWindowFocus: false } },
  });
}
