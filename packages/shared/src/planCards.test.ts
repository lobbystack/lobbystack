import { describe, expect, it } from "vitest";

import { billingPlanCatalog } from "./billing";
import { planCards } from "./planCards";

describe("plan cards", () => {
  it("take prices and minutes from the billing catalog", () => {
    const [free, starter, pro] = planCards("en");
    expect(free!.lines[0]!.label).toBe(`${billingPlanCatalog.free_cloud.voiceSecondsIncluded / 60} voice minutes a month`);
    expect(starter!.price).toEqual({ monthly: `$${billingPlanCatalog.starter.monthlyChargeCents / 100}`, annual: `$${billingPlanCatalog.starter.annualEffectiveMonthlyChargeCents / 100}` });
    expect(pro!.lines[0]).toEqual({ label: "500 voice minutes included", sublabel: "Then $0.18/min" });
  });

  it("describe Free as monthly minutes on a plan that doesn't expire, with a 14-day trial number", () => {
    const minutes = billingPlanCatalog.free_cloud.voiceSecondsIncluded / 60;
    const expected = {
      en: { description: "No card needed", minutes: `${minutes} voice minutes a month`, number: { label: "1 phone number", sublabel: "14-day trial" } },
      fr: { description: "Sans carte bancaire", minutes: `${minutes} minutes vocales par mois`, number: { label: "1 numéro de téléphone", sublabel: "Essai de 14 jours" } },
      es: { description: "Sin tarjeta", minutes: `${minutes} minutos de voz al mes`, number: { label: "1 número de teléfono", sublabel: "Prueba de 14 días" } },
      sr: { description: "Bez kartice", minutes: `${minutes} minuta razgovora mesečno`, number: { label: "1 broj telefona", sublabel: "Proba od 14 dana" } },
    };
    for (const [locale, copy] of Object.entries(expected)) {
      const free = planCards(locale)[0]!;
      expect(free.slug).toBe("free_cloud");
      expect(free.description).toEqual({ monthly: copy.description, annual: copy.description });
      expect(free.lines[0]).toEqual({ label: copy.minutes });
      expect(free.lines[1]).toEqual(copy.number);
      // Only the number is a trial; the plan's description never gives it an end.
      expect(free.description.monthly).not.toMatch(/14/);
    }
  });

  it("show each plan's agent limit", () => {
    expect(billingPlanCatalog.free_cloud.includedAgents).toBe(1);
    expect(planCards("en").map((card) => card.lines.some((line) => line.label === (card.slug === "free_cloud" ? "1 agent" : "Unlimited agents")))).toEqual([true, true, true, true]);
    expect(planCards("fr")[2]!.lines.map((line) => line.label)).toContain("Agents illimités");
  });

  it("show each plan's limit on calls at once", () => {
    const calls = (locale: string) => planCards(locale).map((card) => card.lines[card.slug === "enterprise" ? 3 : 4]!.label);
    expect(calls("en")).toEqual(["5 calls at once", "10 calls at once", "Unlimited calls at once", "Unlimited calls at once"]);
    expect(calls("fr")).toEqual(["5 appels simultanés", "10 appels simultanés", "Appels simultanés illimités", "Appels simultanés illimités"]);
    expect(calls("es")).toEqual(["5 llamadas simultáneas", "10 llamadas simultáneas", "Llamadas simultáneas ilimitadas", "Llamadas simultáneas ilimitadas"]);
    expect(calls("sr")).toEqual(["5 istovremenih poziva", "10 istovremenih poziva", "Neograničeni istovremeni pozivi", "Neograničeni istovremeni pozivi"]);
  });

  it("show each plan's website chats a month from the billing catalog", () => {
    const chats = (locale: string) => planCards(locale).map((card) => card.lines[card.slug === "enterprise" ? 1 : 2]!.label);
    expect(billingPlanCatalog.pro.chatAiTokensIncluded).toBe(2_000);
    expect(chats("en")).toEqual(["50 website chats a month", "500 website chats a month", "2,000 website chats a month", "Unlimited website chats"]);
    expect(chats("fr")).toEqual(["50 clavardages Web par mois", "500 clavardages Web par mois", "2 000 clavardages Web par mois", "Clavardages Web illimités"]);
    expect(chats("es")).toEqual(["50 chats web al mes", "500 chats web al mes", "2000 chats web al mes", "Chats web ilimitados"]);
    expect(chats("sr")).toEqual(["50 četova na sajtu mesečno", "500 četova na sajtu mesečno", "2.000 četova na sajtu mesečno", "Neograničen broj četova na sajtu"]);
  });

  it("gives every language the same cards and lines", () => {
    const shape = (locale: string) => planCards(locale).map((card) => [card.slug, card.lines.length, card.featured]);
    for (const locale of ["fr", "es", "sr"]) expect(shape(locale)).toEqual(shape("en"));
    expect(planCards("fr")[1]!.lines[0]!.sublabel).toBe("Puis 0,20 $/min");
  });

  it("falls back to English for an unknown language", () => {
    expect(planCards("de")).toEqual(planCards("en"));
    expect(planCards("fr-CA")).toEqual(planCards("fr"));
  });
});
