"use client";

import { useCallback, useTransition } from "react";
import { useRouter } from "next/navigation";

/**
 * Moves onboarding on to its next step. A mutation settles as soon as its
 * request resolves, but the next route is still loading, so a button tied to
 * `isPending` flips back to its idle label for the gap in between. Navigating
 * inside a transition keeps `navigating` true until the new step has
 * committed, so the spinner runs to the end.
 *
 * Each step replaces the one before it in the browser's history. Onboarding
 * goes forward only, so an earlier step left in history would send a browser
 * back straight to the current step, once for every step behind it. With one
 * entry, back leaves onboarding in one press, and from checkout it comes back
 * to the step that opened it.
 */
export function useStepNavigation() {
  const router = useRouter();
  const [navigating, startNavigation] = useTransition();

  const navigate = useCallback((href: string) => {
    startNavigation(() => {
      router.replace(href);
    });
  }, [router]);

  const prefetch = useCallback((href: string) => {
    router.prefetch(href);
  }, [router]);

  return { navigate, navigating, prefetch, router };
}
