import type { Locale } from "@/marketing/i18n"

// The pricing page's words, shared by its sections and the homepage preview.
export const pricingSectionCopy = {
  en: {
    heading: "Plans for businesses of every size",
    intro:
      "Start free. Starter and Pro add a dedicated number, more minutes and clear overage rates.",
    monthly: "Monthly",
    annual: "Annual",
    save: "Save 20%",
    compareHeading: "Compare plans in detail",
    compareIntro:
      "Free gives you 15 browser test minutes and 50 website chats a month with no phone number. Starter and Pro add a dedicated number and a 14-day money-back guarantee.",
    billingLabel: "Billing interval",
    tableLabel: "Plan comparison table",
    caption:
      "Feature comparison across Free, Starter, Pro, and Enterprise plans.",
    selfHostedPrompt: "Looking for self-hosted plans?",
    selfHostedLink: "See self-hosted pricing",
    feature: "Feature",
    included: "Included",
    notIncluded: "Not included",
  },
  fr: {
    heading: "Des forfaits pour entreprises de toute taille",
    intro:
      "Commencez gratuitement. Starter et Pro ajoutent un numéro dédié, plus de minutes et des tarifs de dépassement clairs.",
    monthly: "Mensuel",
    annual: "Annuel",
    save: "Économisez 20 %",
    compareHeading: "Comparer les forfaits en détail",
    compareIntro:
      "Free inclut 15 minutes d'essai dans le navigateur et 50 clavardages Web par mois, sans numéro de téléphone. Starter et Pro ajoutent un numéro dédié et une garantie de remboursement de 14 jours.",
    billingLabel: "Intervalle de facturation",
    tableLabel: "Tableau de comparaison des forfaits",
    caption:
      "Comparaison des fonctionnalités entre les forfaits Free, Starter, Pro et Enterprise.",
    selfHostedPrompt: "Vous cherchez les forfaits auto-hébergés ?",
    selfHostedLink: "Voir les tarifs auto-hébergés",
    feature: "Fonctionnalité",
    included: "Inclus",
    notIncluded: "Non inclus",
  },
  es: {
    heading: "Planes para negocios de todos los tamaños",
    intro:
      "Empiece gratis. Starter y Pro añaden un número dedicado, más minutos y tarifas de excedente claras.",
    monthly: "Mensual",
    annual: "Anual",
    save: "Ahorre 20%",
    compareHeading: "Compare los planes en detalle",
    compareIntro:
      "Free le da 15 minutos de prueba en el navegador y 50 chats web al mes, sin número de teléfono. Starter y Pro añaden un número dedicado y una garantía de reembolso de 14 días.",
    billingLabel: "Periodo de facturación",
    tableLabel: "Tabla comparativa de planes",
    caption:
      "Comparación de funciones entre los planes Free, Starter, Pro y Enterprise.",
    selfHostedPrompt: "¿Busca planes autoalojados?",
    selfHostedLink: "Ver precios autoalojados",
    feature: "Función",
    included: "Incluido",
    notIncluded: "No incluido",
  },
  sr: {
    heading: "Paketi za firme svih veličina",
    intro:
      "Počnite besplatno. Starter i Pro donose namenski broj, više minuta i jasne cene prekoračenja.",
    monthly: "Mesečno",
    annual: "Godišnje",
    save: "Uštedite 20%",
    compareHeading: "Detaljno uporedite pakete",
    compareIntro:
      "Free uključuje 15 minuta probnih poziva u pregledaču i 50 četova na sajtu mesečno, bez broja telefona. Starter i Pro dodaju namenski broj i garanciju povraćaja novca od 14 dana.",
    billingLabel: "Period naplate",
    tableLabel: "Tabela poređenja paketa",
    caption: "Poređenje funkcija paketa Free, Starter, Pro i Enterprise.",
    selfHostedPrompt: "Tražite pakete za samostalno hostovanje?",
    selfHostedLink: "Pogledajte cene za samostalno hostovanje",
    feature: "Funkcija",
    included: "Uključeno",
    notIncluded: "Nije uključeno",
  },
} satisfies Record<Locale, Record<string, string>>

/** The Monthly / Annual switch's labels. */
export function billingSwitchLabels(locale: Locale) {
  const { monthly, annual, save, billingLabel } = pricingSectionCopy[locale]
  return { monthly, annual, save, billingLabel }
}
