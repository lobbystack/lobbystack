"use client";

import { createContext, useContext } from "react";

import type { PartnerRole } from "@lobbystack/shared";

/** A partner as the console shows it. */
export type ConsolePartner = { partnerId: string; name: string; role: PartnerRole };

export const PartnerConsoleContext = createContext<ConsolePartner | null>(null);

/** The partner the console is open on. */
export function useConsolePartner(): ConsolePartner {
  const partner = useContext(PartnerConsoleContext);
  if (!partner) throw new Error("useConsolePartner must be used inside PartnerShell.");
  return partner;
}
