import { billingPlanCatalog, contentRetentionDaysByPlan } from "./billing";
import { intlLocale } from "./locales";
import type { PlanCardLocale } from "./planCards";

/**
 * The plan comparison table shown on the pricing page and in onboarding.
 * Allowances, rates and retention come from the billing catalog; the words live here once.
 */
export type ComparisonValue = boolean | string | { included: string; then?: string };
export type ComparisonRow = { feature: string; free: ComparisonValue; starter: ComparisonValue; pro: ComparisonValue; enterprise: ComparisonValue };
export type ComparisonGroup = { category: string; rows: ComparisonRow[] };

type Feature =
  | "voiceMinutes" | "websiteChats" | "outboundCalls" | "alertSms" | "knowledgeStorage" | "phoneNumbers" | "agents" | "concurrentCalls"
  | "callAnswering" | "callerDetails" | "knowledgeAnswers" | "workflows" | "spamFiltering" | "shortCalls" | "multilingual"
  | "appointmentBooking" | "confirmationTexts" | "googleCalendar"
  | "urgentHandoff" | "callTransfers" | "afterHours"
  | "emailNotifications" | "smsNotifications"
  | "summaries" | "history" | "callerProfiles" | "contacts" | "websiteImport"
  | "hosting" | "removeBranding" | "usageBilling" | "support";

type Copy = {
  groups: [string, string, string, string, string, string, string];
  features: Record<Feature, string>;
  /** "Included" agrees with the row's noun: minutes, chats, attempts or SMS notifications. Chats are masculine in French and Spanish, the others feminine in French; only notifications are feminine in Spanish. */
  included: (count: number | string, noun: "minutes" | "chats" | "attempts" | "notifications") => string;
  then: (rate: string, unit: "min" | "attempt" | "segment") => string;
  rate: (cents: number) => string;
  megabytes: (count: number) => string;
  days: (count: number) => string;
  /** Booking is feminine in French and Spanish; summaries, history and contacts are masculine plural. */
  unlimited: { f: string; m: string };
  /** No limit on calls at once. "Calls" is masculine in French and feminine in Spanish. */
  unlimitedCalls: string;
  custom: string;
  multiple: string;
  trialDays: string;
  freeForDays: string;
  dedicated: string;
  managedCloud: string;
  support: { community: string; email: string; priority: string; dedicated: string };
};

const dollars = (cents: number) => (cents / 100).toFixed(2);

const copy: Record<PlanCardLocale, Copy> = {
  en: {
    groups: ["Usage & limits", "Core receptionist", "Booking", "Routing & transfers", "Notifications & messaging", "Data & dashboard", "Deployment & support"],
    features: {
      voiceMinutes: "Voice minutes", websiteChats: "Website chats", outboundCalls: "Transfer attempts", alertSms: "SMS notifications", knowledgeStorage: "Knowledge base", phoneNumbers: "Phone numbers", agents: "Agents",
      callAnswering: "24/7 call answering", callerDetails: "Caller details and message capture", knowledgeAnswers: "Knowledge base answers", workflows: "Plain-language workflows", spamFiltering: "Spam filtering", shortCalls: "Calls under 10s not billed", concurrentCalls: "Calls at once", multilingual: "Speaks 70+ languages",
      appointmentBooking: "Appointment booking", confirmationTexts: "Appointment confirmation texts", googleCalendar: "Google Calendar integration",
      urgentHandoff: "Urgent call handoff", callTransfers: "Call transfers", afterHours: "After-hours answering",
      emailNotifications: "Email notifications", smsNotifications: "SMS notifications",
      summaries: "Call summaries and transcripts", history: "Call history and recordings", callerProfiles: "Caller profiles and notes", contacts: "Contacts", websiteImport: "Website knowledge import",
      hosting: "Hosting", removeBranding: "Remove LobbyStack branding", usageBilling: "Usage-based overages", support: "Support",
    },
    included: (count) => `${count} included`,
    then: (rate, unit) => `then ${rate}/${unit}`,
    rate: (cents) => `$${dollars(cents)}`,
    megabytes: (count) => `${count} MB`,
    days: (count) => `${count} days`,
    unlimited: { f: "Unlimited", m: "Unlimited" },
    unlimitedCalls: "Unlimited",
    custom: "Custom", multiple: "Multiple", trialDays: "For 14 days", freeForDays: "Free for 14 days", dedicated: "1 dedicated",
    managedCloud: "Managed cloud",
    support: { community: "Community", email: "Email", priority: "Priority email", dedicated: "Dedicated implementation" },
  },
  fr: {
    groups: ["Usage et limites", "Réceptionniste IA", "Rendez-vous", "Routage et transferts", "Notifications et messagerie", "Données et tableau de bord", "Hébergement et support"],
    features: {
      voiceMinutes: "Minutes vocales", websiteChats: "Clavardages Web", outboundCalls: "Tentatives de transfert", alertSms: "Notifications SMS", knowledgeStorage: "Base de connaissances", phoneNumbers: "Numéros de téléphone", agents: "Agents",
      callAnswering: "Réponse aux appels 24/7", callerDetails: "Collecte des détails et messages", knowledgeAnswers: "Réponses depuis la base de connaissances", workflows: "Consignes en langage naturel", spamFiltering: "Filtrage du spam", shortCalls: "Appels de moins de 10 s non facturés", concurrentCalls: "Appels simultanés", multilingual: "Parle plus de 70 langues",
      appointmentBooking: "Prise de rendez‑vous", confirmationTexts: "SMS de confirmation de rendez‑vous", googleCalendar: "Intégration Google Calendar",
      urgentHandoff: "Transfert des appels urgents", callTransfers: "Transferts d'appel", afterHours: "Réponse hors horaires",
      emailNotifications: "Notifications par courriel", smsNotifications: "Notifications SMS",
      summaries: "Résumés et transcriptions d’appels", history: "Historique et enregistrements d'appels", callerProfiles: "Profils et notes d'appelants", contacts: "Contacts", websiteImport: "Import depuis votre site web",
      hosting: "Hébergement", removeBranding: "Retirer la mention LobbyStack", usageBilling: "Dépassements à l’usage", support: "Support",
    },
    included: (count, noun) => `${count} ${noun === "chats" ? "inclus" : "incluses"}`,
    then: (rate, unit) => `puis ${rate}/${unit === "attempt" ? "tentative" : unit}`,
    rate: (cents) => `${dollars(cents).replace(".", ",")} $`,
    megabytes: (count) => `${count} Mo`,
    days: (count) => `${count} jours`,
    unlimited: { f: "Illimitée", m: "Illimités" },
    unlimitedCalls: "Illimités",
    custom: "Sur mesure", multiple: "Plusieurs", trialDays: "Pendant 14 jours", freeForDays: "Gratuit 14 jours", dedicated: "1 dédié",
    managedCloud: "Cloud géré",
    support: { community: "Communauté", email: "Courriel", priority: "Courriel prioritaire", dedicated: "Implémentation dédiée" },
  },
  es: {
    groups: ["Uso y límites", "Funciones de recepción", "Reservas", "Enrutamiento y transferencias", "Notificaciones y mensajes", "Datos y panel", "Implementación y soporte"],
    features: {
      voiceMinutes: "Minutos de voz", websiteChats: "Chats web", outboundCalls: "Intentos de transferencia", alertSms: "Notificaciones por SMS", knowledgeStorage: "Base de conocimiento", phoneNumbers: "Números de teléfono", agents: "Agentes",
      callAnswering: "Atención de llamadas 24/7", callerDetails: "Datos y mensajes de quien llama", knowledgeAnswers: "Respuestas desde la base de conocimiento", workflows: "Flujos de trabajo en lenguaje sencillo", spamFiltering: "Filtro de spam", shortCalls: "Llamadas de menos de 10 s sin cargo", concurrentCalls: "Llamadas simultáneas", multilingual: "Habla más de 70 idiomas",
      appointmentBooking: "Reserva de citas", confirmationTexts: "SMS de confirmación de citas", googleCalendar: "Integración con Google Calendar",
      urgentHandoff: "Derivación de llamadas urgentes", callTransfers: "Transferencias de llamadas", afterHours: "Atención fuera de horario",
      emailNotifications: "Notificaciones por correo electrónico", smsNotifications: "Notificaciones por SMS",
      summaries: "Resúmenes y transcripciones de llamadas", history: "Historial y grabaciones de llamadas", callerProfiles: "Perfiles y notas de quienes llaman", contacts: "Contactos", websiteImport: "Importación desde su sitio web",
      hosting: "Alojamiento", removeBranding: "Quitar la marca de LobbyStack", usageBilling: "Excedentes según el uso", support: "Soporte",
    },
    included: (count, noun) => `${count} ${noun === "notifications" ? "incluidas" : "incluidos"}`,
    then: (rate, unit) => `luego ${rate}/${unit === "attempt" ? "intento" : unit === "segment" ? "segmento" : unit}`,
    rate: (cents) => `$${dollars(cents)}`,
    megabytes: (count) => `${count} MB`,
    days: (count) => `${count} días`,
    unlimited: { f: "Ilimitada", m: "Ilimitados" },
    unlimitedCalls: "Ilimitadas",
    custom: "A medida", multiple: "Varios", trialDays: "Durante 14 días", freeForDays: "Gratis 14 días", dedicated: "1 dedicado",
    managedCloud: "Nube gestionada",
    support: { community: "Comunidad", email: "Correo electrónico", priority: "Correo prioritario", dedicated: "Implementación dedicada" },
  },
  sr: {
    groups: ["Potrošnja i limiti", "Osnovne funkcije recepcionera", "Zakazivanje", "Rutiranje i preusmeravanje", "Obaveštenja i poruke", "Podaci i kontrolna tabla", "Hosting i podrška"],
    features: {
      voiceMinutes: "Minuti razgovora", websiteChats: "Četovi na sajtu", outboundCalls: "Pokušaji preusmeravanja", alertSms: "SMS obaveštenja", knowledgeStorage: "Baza znanja", phoneNumbers: "Brojevi telefona", agents: "Agenti",
      callAnswering: "Odgovaranje na pozive 24/7", callerDetails: "Beleženje podataka i poruka pozivalaca", knowledgeAnswers: "Odgovori iz baze znanja", workflows: "Tokovi rada na običnom jeziku", spamFiltering: "Filtriranje spama", shortCalls: "Pozivi kraći od 10 s se ne naplaćuju", concurrentCalls: "Istovremeni pozivi", multilingual: "Govori više od 70 jezika",
      appointmentBooking: "Zakazivanje termina", confirmationTexts: "SMS potvrde termina", googleCalendar: "Google Calendar integracija",
      urgentHandoff: "Prosleđivanje hitnih poziva", callTransfers: "Preusmeravanje poziva", afterHours: "Odgovaranje van radnog vremena",
      emailNotifications: "Obaveštenja e-poštom", smsNotifications: "SMS obaveštenja",
      summaries: "Rezimei i transkripti poziva", history: "Istorija i snimci poziva", callerProfiles: "Profili i beleške pozivalaca", contacts: "Kontakti", websiteImport: "Uvoz znanja sa sajta",
      hosting: "Hosting", removeBranding: "Uklanjanje oznake LobbyStack", usageBilling: "Prekoračenja prema potrošnji", support: "Podrška",
    },
    included: (count) => `${count} uključeno`,
    then: (rate, unit) => `zatim ${rate}/${unit === "attempt" ? "pokušaj" : unit}`,
    rate: (cents) => `$${dollars(cents)}`,
    megabytes: (count) => `${count} MB`,
    days: (count) => `${count} dana`,
    unlimited: { f: "Neograničeno", m: "Neograničeno" },
    unlimitedCalls: "Neograničeno",
    custom: "Po dogovoru", multiple: "Više", trialDays: "Tokom 14 dana", freeForDays: "Besplatno 14 dana", dedicated: "1 namenski",
    managedCloud: "Upravljani cloud",
    support: { community: "Zajednica", email: "E-pošta", priority: "Prioritetna e-pošta", dedicated: "Posvećena implementacija" },
  },
};

const { free_cloud: free, starter, pro } = billingPlanCatalog;
const enterprise = billingPlanCatalog.enterprise;

export function planComparison(requested: string): ComparisonGroup[] {
  // Numbers follow the table's language, English for one it doesn't have.
  const locale = requested.slice(0, 2) in copy ? requested.slice(0, 2) : "en";
  const c = copy[locale as PlanCardLocale];
  const row = (feature: Feature, free: ComparisonValue, paid: ComparisonValue | { starter: ComparisonValue; pro: ComparisonValue }, enterprise: ComparisonValue = true): ComparisonRow => {
    const split = typeof paid === "object" && "starter" in paid ? paid : { starter: paid, pro: paid };
    return { feature: c.features[feature], free, starter: split.starter, pro: split.pro, enterprise };
  };
  const allowance = (count: number, rateCents: number, unit: "min" | "attempt" | "segment", noun: "minutes" | "attempts" | "notifications") => ({ included: c.included(count, noun), then: c.then(c.rate(rateCents), unit) });
  const mb = (bytes: number) => c.megabytes(bytes / (1024 * 1024));
  const number = (value: number) => new Intl.NumberFormat(intlLocale(locale)).format(value);
  // Enterprise shows no limit.
  const chats = (included: number | null) => included === null ? c.unlimited.m : { included: c.included(number(included), "chats") };
  const agentLimit = (limit: number | null) => limit === null ? c.unlimited.m : String(limit);
  const callLimit = (limit: number | null) => limit === null ? c.unlimitedCalls : String(limit);
  return [
    { category: c.groups[0], rows: [
      row("voiceMinutes", { included: c.included(free.voiceSecondsIncluded / 60, "minutes") }, { starter: allowance(starter.voiceSecondsIncluded / 60, starter.voiceOverageRatePerMinuteCents, "min", "minutes"), pro: allowance(pro.voiceSecondsIncluded / 60, pro.voiceOverageRatePerMinuteCents, "min", "minutes") }, c.custom),
      row("websiteChats", chats(free.chatAiTokensIncluded), { starter: chats(starter.chatAiTokensIncluded), pro: chats(pro.chatAiTokensIncluded) }, chats(null)),
      row("outboundCalls", { included: c.included(free.outboundCallAttemptsIncluded, "attempts") }, { starter: allowance(starter.outboundCallAttemptsIncluded, starter.outboundCallAttemptOverageRateCents, "attempt", "attempts"), pro: allowance(pro.outboundCallAttemptsIncluded, pro.outboundCallAttemptOverageRateCents, "attempt", "attempts") }, c.custom),
      row("alertSms", { included: c.included(free.alertSmsSegmentsIncluded, "notifications") }, { starter: allowance(starter.alertSmsSegmentsIncluded, starter.alertSmsOverageRatePerSegmentCents, "segment", "notifications"), pro: allowance(pro.alertSmsSegmentsIncluded, pro.alertSmsOverageRatePerSegmentCents, "segment", "notifications") }, c.custom),
      row("knowledgeStorage", mb(free.knowledgeStorageBytes), { starter: mb(starter.knowledgeStorageBytes), pro: mb(pro.knowledgeStorageBytes) }, c.custom),
      row("phoneNumbers", false, c.dedicated, c.multiple),
      // A plan with no agent limit says Unlimited. "Agents" is masculine in French and Spanish.
      row("agents", agentLimit(free.includedAgents), { starter: agentLimit(starter.includedAgents), pro: agentLimit(pro.includedAgents) }, agentLimit(enterprise.includedAgents)),
      // Phone and browser calls the agents take at the same time.
      row("concurrentCalls", callLimit(free.concurrentCalls), { starter: callLimit(starter.concurrentCalls), pro: callLimit(pro.concurrentCalls) }, callLimit(enterprise.concurrentCalls)),
    ] },
    { category: c.groups[1], rows: [
      row("callAnswering", false, true),
      row("callerDetails", true, true),
      row("knowledgeAnswers", true, true),
      row("workflows", true, true),
      row("spamFiltering", true, true),
      row("shortCalls", true, true),
      row("multilingual", true, true),
    ] },
    { category: c.groups[2], rows: [
      row("appointmentBooking", c.unlimited.f, c.unlimited.f, c.unlimited.f),
      row("confirmationTexts", false, true),
      row("googleCalendar", true, true),
    ] },
    { category: c.groups[3], rows: [
      row("urgentHandoff", true, true),
      row("callTransfers", true, true),
      row("afterHours", false, true),
    ] },
    { category: c.groups[4], rows: [
      row("emailNotifications", true, true),
      row("smsNotifications", true, true),
    ] },
    { category: c.groups[5], rows: [
      row("summaries", c.unlimited.m, c.unlimited.m, c.unlimited.m),
      // Recordings and transcripts are deleted after the plan's retention period.
      row("history", c.days(contentRetentionDaysByPlan.free_cloud.recordings), { starter: c.days(contentRetentionDaysByPlan.starter.recordings), pro: c.days(contentRetentionDaysByPlan.pro.recordings) }, c.custom),
      row("callerProfiles", true, true),
      row("contacts", c.unlimited.m, c.unlimited.m, c.unlimited.m),
      row("websiteImport", true, true),
    ] },
    { category: c.groups[6], rows: [
      row("hosting", c.managedCloud, c.managedCloud, c.managedCloud),
      row("removeBranding", false, true),
      row("usageBilling", false, true),
      row("support", c.support.community, { starter: c.support.email, pro: c.support.priority }, c.support.dedicated),
    ] },
  ];
}
