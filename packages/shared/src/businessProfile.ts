import { normalizeRuntimeLocale, type RuntimeLocale } from "./locales";

/**
 * The title of the text entry that keeps a summary a person wrote, once the
 * business profile replaced the summary. Migration 0220 writes the same
 * titles; a test checks they match.
 */
export const BUSINESS_SUMMARY_ENTRY_TITLES: Record<RuntimeLocale, string> = {
  en: "Business summary",
  fr: "Résumé de l'entreprise",
  es: "Resumen del negocio",
  sr: "Sažetak firme",
  de: "Unternehmensübersicht",
  pt: "Resumo da empresa",
  it: "Riepilogo dell'attività",
  nl: "Bedrijfsoverzicht",
  pl: "Podsumowanie firmy",
  tr: "İşletme özeti",
  vi: "Tóm tắt doanh nghiệp",
  tl: "Buod ng negosyo",
  sv: "Företagsöversikt",
  ru: "Описание компании",
  uk: "Опис компанії",
};

export function businessSummaryEntryTitle(locale: string | null | undefined): string {
  return BUSINESS_SUMMARY_ENTRY_TITLES[normalizeRuntimeLocale(locale)];
}

/** Sent with PATCH /receptionist summary, which the profile replaced. */
export const PROFILE_READ_ONLY_MESSAGE = "The business profile is written from the business's knowledge, so it can't be set. Add a knowledge entry with these facts instead.";
