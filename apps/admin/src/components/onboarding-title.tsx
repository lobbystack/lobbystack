"use client";

import { createContext, useContext, useEffect } from "react";

/** Sets the onboarding page's title to another translation key, or back to the route's own with null. */
const OnboardingTitleContext = createContext<((key: string | null) => void) | null>(null);

export const OnboardingTitleProvider = OnboardingTitleContext.Provider;

/** Shows `key` as the page title while the caller renders it, as the number step does while it asks for the mobile. */
export function useOnboardingTitle(key: string | null): void {
  const setTitle = useContext(OnboardingTitleContext);
  useEffect(() => {
    if (!setTitle) return;
    setTitle(key);
    return () => setTitle(null);
  }, [key, setTitle]);
}
