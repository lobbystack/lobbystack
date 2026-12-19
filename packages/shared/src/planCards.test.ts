import { describe, expect, it } from "vitest";

import { billingPlanCatalog } from "./billing";
import { planCards } from "./planCards";

describe("plan cards", () => {
  it("take prices and minutes from the billing catalog", () => {
    const [free, starter, pro] = planCards("en");
    expect(free!.lines[0]!.label).toBe(`${billingPlanCatalog.free_cloud.voiceSecondsIncluded / 60} browser test minutes a month`);
    expect(starter!.price).toEqual({ monthly: `$${billingPlanCatalog.starter.monthlyChargeCents / 100}`, annual: `$${billingPlanCatalog.starter.annualEffectiveMonthlyChargeCents / 100}` });
    expect(pro!.lines[0]).toEqual({ label: "500 voice minutes included", sublabel: "Then $0.18/min" });
  });

  it("describe Free as browser test minutes and website chat with a badge, with no phone number", () => {
    const minutes = billingPlanCatalog.free_cloud.voiceSecondsIncluded / 60;
    const expected = {
      en: { description: "No card needed", minutes: `${minutes} browser test minutes a month`, channel: { label: "Website chat and browser testing", sublabel: "No phone number" } },
      fr: { description: "Sans carte bancaire", minutes: `${minutes} minutes d'essai dans le navigateur par mois`, channel: { label: "Clavardage Web et essais dans le navigateur", sublabel: "Sans numéro de téléphone" } },
      es: { description: "Sin tarjeta", minutes: `${minutes} minutos de prueba en el navegador al mes`, channel: { label: "Chat web y pruebas en el navegador", sublabel: "Sin número de teléfono" } },
      sr: { description: "Bez kartice", minutes: `${minutes} minuta probnih poziva u pregledaču mesečno`, channel: { label: "Čet na sajtu i testiranje u pregledaču", sublabel: "Bez broja telefona" } },
    };
    for (const [locale, copy] of Object.entries(expected)) {
      const free = planCards(locale)[0]!;
      expect(free.slug).toBe("free_cloud");
      expect(free.description).toEqual({ monthly: copy.description, annual: copy.description });
      expect(free.lines[0]).toEqual({ label: copy.minutes });
      expect(free.lines[1]).toEqual(copy.channel);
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
    expect(calls("en")).toEqual(["2 calls at once", "10 calls at once", "Unlimited calls at once", "Unlimited calls at once"]);
    expect(calls("fr")).toEqual(["2 appels simultanés", "10 appels simultanés", "Appels simultanés illimités", "Appels simultanés illimités"]);
    expect(calls("es")).toEqual(["2 llamadas simultáneas", "10 llamadas simultáneas", "Llamadas simultáneas ilimitadas", "Llamadas simultáneas ilimitadas"]);
    expect(calls("sr")).toEqual(["2 istovremena poziva", "10 istovremenih poziva", "Neograničeni istovremeni pozivi", "Neograničeni istovremeni pozivi"]);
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
