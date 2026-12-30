import { ClosingCta } from "@/marketing/components/system/ClosingCta"
import { appSignupUrl } from "@/marketing/lib/app-links"
import { getCopy, type Locale } from "@/marketing/i18n"

type CtaSectionProps = {
  locale?: Locale
}

const ctaCopy = {
  en: {
    headingStart: "Never miss another",
    headingMiddle: "ready-to-book",
    headingEnd: "caller",
    body: "Start free with 15 browser test minutes and 50 website chats a month. Starter and Pro add a dedicated phone number and a 14-day money-back guarantee.",
  },
  fr: {
    headingStart: "Ne manquez plus aucun",
    headingMiddle: "appel prêt à réserver",
    headingEnd: "",
    body: "Commencez gratuitement avec 15 minutes d’essai dans le navigateur et 50 clavardages Web par mois. Starter et Pro ajoutent un numéro de téléphone dédié et une garantie de remboursement de 14 jours.",
  },
  es: {
    headingStart: "No vuelva a perder",
    headingMiddle: "ninguna llamada",
    headingEnd: "lista para reservar",
    body: "Empiece gratis con 15 minutos de prueba en el navegador y 50 chats web al mes. Starter y Pro añaden un número de teléfono dedicado y una garantía de reembolso de 14 días.",
  },
  sr: {
    headingStart: "Ne propustite više nijednog",
    headingMiddle: "klijenta koji",
    headingEnd: "želi termin",
    body: "Počnite besplatno uz 15 minuta probnih poziva u pregledaču i 50 četova na sajtu mesečno. Starter i Pro dodaju namenski broj telefona i garanciju povraćaja novca od 14 dana.",
  },
} satisfies Record<Locale, Record<string, string>>

export function CtaSection({ locale = "en" }: CtaSectionProps) {
  const copy = getCopy(locale)
  const localCopy = ctaCopy[locale]
  const signup = appSignupUrl(locale)
  return (
    <ClosingCta
      titleLines={[localCopy.headingStart, [localCopy.headingMiddle, localCopy.headingEnd].filter(Boolean).join(" ")]}
      body={localCopy.body}
      primary={{
        label: copy.common.tryFree,
        href: signup,
        attributes: {
          "data-ph-signup-cta": true,
          "data-ph-capture-attribute-section": "final_cta",
          "data-ph-capture-attribute-action": "try_for_free",
          "data-ph-capture-attribute-destination": signup,
        },
      }}
      footnote={copy.common.noCreditCardCancelAnytime}
    />
  )
}
