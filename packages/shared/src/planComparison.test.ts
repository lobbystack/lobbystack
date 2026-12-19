import { describe, expect, it } from "vitest";

import { billingPlanCatalog, contentRetentionDaysByPlan } from "./billing";
import { planComparison } from "./planComparison";

const rowsOf = (locale: string) => planComparison(locale).flatMap((group) => group.rows);

describe("plan comparison", () => {
  it("takes allowances, rates and retention from the billing catalog", () => {
    const rows = rowsOf("en");
    const find = (feature: string) => rows.find((row) => row.feature === feature)!;
    expect(find("Voice minutes").pro).toEqual({ included: `${billingPlanCatalog.pro.voiceSecondsIncluded / 60} included`, then: "then $0.18/min" });
    expect(find("Transfer attempts").starter).toEqual({ included: `${billingPlanCatalog.starter.outboundCallAttemptsIncluded} included`, then: "then $0.02/attempt" });
    expect(find("Knowledge base").free).toBe("1 MB");
    expect(find("Agents")).toMatchObject({ free: String(billingPlanCatalog.free_cloud.includedAgents), starter: "Unlimited", pro: "Unlimited", enterprise: "Unlimited" });
    expect(find("Calls at once")).toEqual({ feature: "Calls at once", free: "2", starter: "10", pro: "Unlimited", enterprise: "Unlimited" });
    expect(find("Phone numbers")).toEqual({ feature: "Phone numbers", free: false, starter: "1 dedicated", pro: "1 dedicated", enterprise: "Multiple" });
    expect(find("Remove LobbyStack branding")).toEqual({ feature: "Remove LobbyStack branding", free: false, starter: true, pro: true, enterprise: true });
    expect(find("Call history and recordings")).toMatchObject({ free: `${contentRetentionDaysByPlan.free_cloud.recordings} days`, starter: `${contentRetentionDaysByPlan.starter.recordings} days` });
  });

  it("gives every language the same groups and rows", () => {
    const shape = (locale: string) => planComparison(locale).map((group) => group.rows.map((row) => [row.free, row.starter, row.pro, row.enterprise].map((value) => typeof value)));
    for (const locale of ["fr", "es", "sr"]) expect(shape(locale)).toEqual(shape("en"));
  });

  it("writes the limit on calls at once in each language", () => {
    const callsAtOnce = (locale: string) => planComparison(locale)[0]!.rows.at(-1)!;
    expect(callsAtOnce("fr")).toEqual({ feature: "Appels simultanés", free: "2", starter: "10", pro: "Illimités", enterprise: "Illimités" });
    expect(callsAtOnce("es")).toEqual({ feature: "Llamadas simultáneas", free: "2", starter: "10", pro: "Ilimitadas", enterprise: "Ilimitadas" });
    expect(callsAtOnce("sr")).toEqual({ feature: "Istovremeni pozivi", free: "2", starter: "10", pro: "Neograničeno", enterprise: "Neograničeno" });
  });

  it("gives each plan's website chats, which stop at the allowance", () => {
    const chats = (locale: string) => planComparison(locale)[0]!.rows[1]!;
    expect(chats("en")).toEqual({ feature: "Website chats", free: { included: "50 included" }, starter: { included: "500 included" }, pro: { included: "2,000 included" }, enterprise: "Unlimited" });
    expect(chats("fr")).toEqual({ feature: "Clavardages Web", free: { included: "50 inclus" }, starter: { included: "500 inclus" }, pro: { included: "2 000 inclus" }, enterprise: "Illimités" });
    expect(chats("es")).toEqual({ feature: "Chats web", free: { included: "50 incluidos" }, starter: { included: "500 incluidos" }, pro: { included: "2000 incluidos" }, enterprise: "Ilimitados" });
    expect(chats("sr")).toEqual({ feature: "Četovi na sajtu", free: { included: "50 uključeno" }, starter: { included: "500 uključeno" }, pro: { included: "2.000 uključeno" }, enterprise: "Neograničeno" });
  });

  it("agrees French counts with their nouns", () => {
    const rows = rowsOf("fr");
    expect(rows.find((row) => row.feature === "Notifications SMS")!.pro).toEqual({ included: "200 incluses", then: "puis 0,02 $/segment" });
    expect(rows.find((row) => row.feature === "Tentatives de transfert")!.pro).toEqual({ included: "100 incluses", then: "puis 0,02 $/tentative" });
  });
});
