import { Check } from "lucide-react"
import { ButtonLink } from "@/marketing/components/system/ButtonLink"
import { SectionTitle } from "@/marketing/components/system/SectionTitle"
import { eyebrow } from "@/marketing/lib/eyebrows"
import { getCopy, localizeHref, type Locale } from "@/marketing/i18n"

const includedCopy = {
  en: {
    headingStart: "Answer telephone calls with",
    headingEmphasis: "Starter or Pro",
    intro:
      "Free gives you 15 browser test minutes and 50 website chats a month with no phone number. Choose Starter or Pro for a dedicated number, a 14-day money-back guarantee and the telephone features below.",
    label: "Included on Starter and Pro",
    features: [
      "Call answering",
      "Plain-language workflows",
      "Appointment booking",
      "Appointment confirmation texts",
      "Call recordings",
      "Transfers",
      "Call summaries",
      "Email notifications",
      "SMS notifications",
      "Spam filtering",
      "Calls under 10 seconds excluded",
      "Calls at once: 10 on Starter, no limit on Pro",
      "Knowledge base",
      "Dashboard and call history",
    ],
  },
  fr: {
    headingStart: "Recevez des appels téléphoniques avec",
    headingEmphasis: "Starter ou Pro",
    intro:
      "Free vous donne 15 minutes d’essai dans le navigateur et 50 clavardages Web par mois, sans numéro de téléphone. Choisissez Starter ou Pro pour un numéro dédié, une garantie de remboursement de 14 jours et les fonctions téléphoniques ci-dessous.",
    label: "Inclus dans Starter et Pro",
    features: [
      "Réponse aux appels",
      "Consignes en langage naturel",
      "Prise de rendez‑vous",
      "SMS de confirmation",
      "Enregistrements d’appels",
      "Transferts",
      "Résumés d’appels",
      "Notifications par courriel",
      "Notifications SMS",
      "Filtrage du spam",
      "Appels de moins de 10 secondes exclus",
      "Appels simultanés : 10 sur Starter, sans limite sur Pro",
      "Base de connaissances",
      "Tableau de bord et historique d’appels",
    ],
  },
  es: {
    headingStart: "Conteste llamadas telefónicas con",
    headingEmphasis: "Starter o Pro",
    intro:
      "Free le da 15 minutos de prueba en el navegador y 50 chats web al mes, sin número de teléfono. Elija Starter o Pro para tener un número dedicado, una garantía de reembolso de 14 días y las funciones telefónicas de abajo.",
    label: "Incluido en Starter y Pro",
    features: [
      "Atención de llamadas",
      "Flujos en lenguaje sencillo",
      "Reserva de citas",
      "SMS de confirmación de citas",
      "Grabaciones de llamadas",
      "Transferencias",
      "Resúmenes de llamadas",
      "Notificaciones por correo",
      "Notificaciones por SMS",
      "Filtro de spam",
      "Llamadas de menos de 10 segundos excluidas",
      "Llamadas simultáneas: 10 en Starter, sin límite en Pro",
      "Base de conocimiento",
      "Panel e historial de llamadas",
    ],
  },
  sr: {
    headingStart: "Odgovarajte na telefonske pozive uz",
    headingEmphasis: "Starter ili Pro",
    intro:
      "Paket Free Vam daje 15 minuta probnih poziva u pregledaču i 50 četova na sajtu mesečno, bez broja telefona. Izaberite Starter ili Pro za namenski broj, garanciju povraćaja novca od 14 dana i telefonske funkcije ispod.",
    label: "Uključeno u Starter i Pro",
    features: [
      "Odgovaranje na pozive",
      "Tokovi rada običnim jezikom",
      "Zakazivanje termina",
      "SMS potvrde termina",
      "Snimci poziva",
      "Preusmeravanja",
      "Rezimei poziva",
      "Obaveštenja e-poštom",
      "SMS obaveštenja",
      "Filtriranje spama",
      "Pozivi kraći od 10 sekundi se ne računaju",
      "Istovremeni pozivi: 10 na Starter, bez ograničenja na Pro",
      "Baza znanja",
      "Kontrolna tabla i istorija poziva",
    ],
  },
} satisfies Record<
  Locale,
  {
    headingStart: string
    headingEmphasis: string
    intro: string
    label: string
    features: string[]
  }
>

type IncludedOnEveryPlanProps = {
  locale?: Locale
}

export function IncludedOnEveryPlan({
  locale = "en",
}: IncludedOnEveryPlanProps) {
  const copy = includedCopy[locale]
  const common = getCopy(locale).common

  return (
    <section className="section-spacing" id="included">
      <div className="mx-auto max-w-site px-6">
        {/* Section intro */}
        <SectionTitle eyebrow={eyebrow(locale, "features.everyPlan")} intro={copy.intro} className="max-w-3xl">
          {copy.headingStart} {copy.headingEmphasis}
        </SectionTitle>

        {/* Checkmark card */}
        <div className="mt-12 rounded-2xl border border-border/60 bg-beige p-8 md:p-10">
          <p className="eyebrow mb-6">
            {copy.label}
          </p>

          <div className="grid gap-x-8 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
            {copy.features.map((feature) => (
              <div
                key={feature}
                className="flex items-center gap-2.5 text-base text-foreground/80"
              >
                <Check className="size-4 shrink-0 text-beige-foreground" />
                {feature}
              </div>
            ))}
          </div>
        </div>

        {/* CTA */}
        <div className="mt-8">
          <ButtonLink
            href={localizeHref(locale, "/pricing/")}
            variant="secondary"
            data-ph-capture-attribute-section="included_every_plan"
            data-ph-capture-attribute-action="view_pricing"
            data-ph-capture-attribute-destination="/pricing/"
          >
            {common.viewPricing}
          </ButtonLink>
        </div>
      </div>
    </section>
  )
}
