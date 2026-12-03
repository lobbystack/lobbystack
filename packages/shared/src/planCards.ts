import { billingPlanCatalog } from "./billing";

/**
 * The plan cards shown on the pricing page, in the upgrade dialog and in onboarding.
 * Prices, minutes and overage rates come from billingPlanCatalog; the words live here once.
 */
export type PlanCardLocale = "en" | "fr" | "es" | "sr";
export type PlanCardSlug = "free_cloud" | "starter" | "pro" | "enterprise";
export type PlanCardLine = { label: string; sublabel?: string };
export type PlanCard = {
  slug: PlanCardSlug;
  name: string;
  price: { monthly: string; annual: string };
  period: string;
  description: { monthly: string; annual: string };
  cta: string;
  lines: PlanCardLine[];
  /** The plan most businesses should pick. */
  featured: boolean;
};

type Copy = {
  perMonth: string;
  billedMonthly: string;
  billedAnnually: string;
  minutes: (count: number) => string;
  then: (rate: string) => string;
  rate: (cents: number) => string;
  /** The plan's limit on calls at once, or none. */
  calls: (limit: number | null) => string;
  integrations: string;
  /** The agent limit on a card: a number of agents, or none. */
  agents: (limit: number | null) => string;
  /** Free's minutes reset each month; only its number is a 14-day trial. */
  free: { description: string; minutes: (count: number) => string; cta: string; number: string; numberTrial: string; support: string };
  starter: { cta: string; number: string; support: string };
  pro: { cta: string; number: string; support: string };
  enterprise: { price: string; description: string; cta: string; numbers: string; limits: string; support: string };
};

const dollars = (cents: number) => (cents / 100).toFixed(2);

const copy: Record<PlanCardLocale, Copy> = {
  en: {
    perMonth: "/mo",
    billedMonthly: "Per month, billed monthly",
    billedAnnually: "Per month, billed annually",
    minutes: (count) => `${count} voice minutes included`,
    then: (rate) => `Then ${rate}/min`,
    rate: (cents) => `$${dollars(cents)}`,
    calls: (limit) => limit === null ? "Unlimited calls at once" : limit === 1 ? "1 call at once" : `${limit} calls at once`,
    integrations: "Zapier, webhook and MCP integrations",
    agents: (limit) => limit === null ? "Unlimited agents" : limit === 1 ? "1 agent" : `${limit} agents`,
    free: { description: "No card needed", minutes: (count) => `${count} voice minutes a month`, cta: "Start free", number: "1 phone number", numberTrial: "14-day trial", support: "Community support" },
    starter: { cta: "Get Starter", number: "1 dedicated business number", support: "Email support" },
    pro: { cta: "Get Pro", number: "1 dedicated business number", support: "Priority email support" },
    enterprise: { price: "Custom", description: "For higher volume", cta: "Contact us", numbers: "Multiple dedicated numbers", limits: "Custom usage limits", support: "Dedicated implementation support" },
  },
  fr: {
    perMonth: "/mois",
    billedMonthly: "Par mois, facturé mensuellement",
    billedAnnually: "Par mois, facturé annuellement",
    minutes: (count) => `${count} minutes vocales incluses`,
    then: (rate) => `Puis ${rate}/min`,
    rate: (cents) => `${dollars(cents).replace(".", ",")} $`,
    calls: (limit) => limit === null ? "Appels simultanés illimités" : limit === 1 ? "1 appel à la fois" : `${limit} appels simultanés`,
    integrations: "Intégrations Zapier, webhooks et MCP",
    agents: (limit) => limit === null ? "Agents illimités" : limit === 1 ? "1 agent" : `${limit} agents`,
    free: { description: "Sans carte bancaire", minutes: (count) => `${count} minutes vocales par mois`, cta: "Commencer gratuitement", number: "1 numéro de téléphone", numberTrial: "Essai de 14 jours", support: "Support communautaire" },
    starter: { cta: "Choisir Starter", number: "1 numéro d'entreprise dédié", support: "Support par courriel" },
    pro: { cta: "Choisir Pro", number: "1 numéro d'entreprise dédié", support: "Support prioritaire par courriel" },
    enterprise: { price: "Sur mesure", description: "Pour les volumes élevés", cta: "Nous contacter", numbers: "Plusieurs numéros dédiés", limits: "Limites d'utilisation sur mesure", support: "Accompagnement dédié à l’implémentation" },
  },
  es: {
    perMonth: "/mes",
    billedMonthly: "Por mes, facturación mensual",
    billedAnnually: "Por mes, facturación anual",
    minutes: (count) => `${count} minutos de voz incluidos`,
    then: (rate) => `Luego ${rate}/min`,
    rate: (cents) => `$${dollars(cents)}`,
    calls: (limit) => limit === null ? "Llamadas simultáneas ilimitadas" : limit === 1 ? "1 llamada a la vez" : `${limit} llamadas simultáneas`,
    integrations: "Integraciones con Zapier, webhooks y MCP",
    agents: (limit) => limit === null ? "Agentes ilimitados" : limit === 1 ? "1 agente" : `${limit} agentes`,
    free: { description: "Sin tarjeta", minutes: (count) => `${count} minutos de voz al mes`, cta: "Empezar gratis", number: "1 número de teléfono", numberTrial: "Prueba de 14 días", support: "Soporte de la comunidad" },
    starter: { cta: "Elegir Starter", number: "1 número dedicado para su negocio", support: "Soporte por correo" },
    pro: { cta: "Elegir Pro", number: "1 número dedicado para su negocio", support: "Soporte prioritario por correo" },
    enterprise: { price: "A medida", description: "Para mayor volumen", cta: "Contáctenos", numbers: "Varios números dedicados", limits: "Límites de uso a medida", support: "Soporte dedicado para la implementación" },
  },
  sr: {
    perMonth: "/mes.",
    billedMonthly: "Mesečno, uz mesečnu naplatu",
    billedAnnually: "Mesečno, uz godišnju naplatu",
    minutes: (count) => `${count} minuta razgovora uključeno`,
    then: (rate) => `Zatim ${rate}/min`,
    rate: (cents) => `$${dollars(cents)}`,
    calls: (limit) => {
      if (limit === null) return "Neograničeni istovremeni pozivi";
      const lastTwo = limit % 100;
      const last = limit % 10;
      if (last === 1 && lastTwo !== 11) return `${limit} istovremeni poziv`;
      if (last >= 2 && last <= 4 && (lastTwo < 12 || lastTwo > 14)) return `${limit} istovremena poziva`;
      return `${limit} istovremenih poziva`;
    },
    integrations: "Zapier, webhook i MCP integracije",
    agents: (limit) => limit === null ? "Neograničen broj agenata" : limit === 1 ? "1 agent" : `${limit} agenta`,
    free: { description: "Bez kartice", minutes: (count) => `${count} minuta razgovora mesečno`, cta: "Počnite besplatno", number: "1 broj telefona", numberTrial: "Proba od 14 dana", support: "Podrška zajednice" },
    starter: { cta: "Izaberite Starter", number: "1 namenski poslovni broj", support: "Podrška putem e-pošte" },
    pro: { cta: "Izaberite Pro", number: "1 namenski poslovni broj", support: "Prioritetna podrška putem e-pošte" },
    enterprise: { price: "Po dogovoru", description: "Za veći obim", cta: "Kontaktirajte nas", numbers: "Više namenskih brojeva", limits: "Prilagođeni limiti potrošnje", support: "Posvećena podrška pri implementaciji" },
  },
};

const price = (cents: number) => `$${cents / 100}`;

function paidCard(slug: "starter" | "pro", c: Copy, name: string): PlanCard {
  const plan = billingPlanCatalog[slug];
  const text = c[slug];
  return {
    slug,
    name,
    price: { monthly: price(plan.monthlyChargeCents), annual: price(plan.annualEffectiveMonthlyChargeCents) },
    period: c.perMonth,
    description: { monthly: c.billedMonthly, annual: c.billedAnnually },
    cta: text.cta,
    lines: [
      { label: c.minutes(plan.voiceSecondsIncluded / 60), sublabel: c.then(c.rate(plan.voiceOverageRatePerMinuteCents)) },
      { label: text.number },
      { label: c.agents(plan.includedAgents) },
      { label: c.calls(plan.concurrentCalls) },
      { label: c.integrations },
      { label: text.support },
    ],
    featured: slug === "pro",
  };
}

export function planCards(locale: string): PlanCard[] {
  const c = copy[(locale.slice(0, 2) as PlanCardLocale)] ?? copy.en;
  const free = billingPlanCatalog.free_cloud;
  return [
    {
      slug: "free_cloud",
      name: "Free",
      price: { monthly: price(free.monthlyChargeCents), annual: price(free.monthlyChargeCents) },
      period: "",
      description: { monthly: c.free.description, annual: c.free.description },
      cta: c.free.cta,
      lines: [{ label: c.free.minutes(free.voiceSecondsIncluded / 60) }, { label: c.free.number, sublabel: c.free.numberTrial }, { label: c.agents(free.includedAgents) }, { label: c.calls(free.concurrentCalls) }, { label: c.integrations }, { label: c.free.support }],
      featured: false,
    },
    paidCard("starter", c, "Starter"),
    paidCard("pro", c, "Pro"),
    {
      slug: "enterprise",
      name: "Enterprise",
      price: { monthly: c.enterprise.price, annual: c.enterprise.price },
      period: "",
      description: { monthly: c.enterprise.description, annual: c.enterprise.description },
      cta: c.enterprise.cta,
      lines: [{ label: c.enterprise.numbers }, { label: c.agents(billingPlanCatalog.enterprise.includedAgents) }, { label: c.calls(billingPlanCatalog.enterprise.concurrentCalls) }, { label: c.integrations }, { label: c.enterprise.limits }, { label: c.enterprise.support }],
      featured: false,
    },
  ];
}
