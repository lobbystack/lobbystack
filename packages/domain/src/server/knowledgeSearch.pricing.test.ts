import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { KnowledgePassage } from "../knowledgeRanking";

const mocks = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock("@lobbystack/db", async original => ({ ...(await original<typeof import("@lobbystack/db")>()), withBusinessTransaction: mocks.transaction }));
import { searchKnowledgeEvidence } from "./knowledge";

// A software business's site as search sees it: a pricing page, a
// self-hosted pricing page, industry pages that each answer a few FAQs,
// feature pages, a calculator, blog posts and a docs site. Each passage opens
// with the section heading chunkText starts it at.
const SITE = "https://lobbystack.com";
const DOCS = "https://docs.lobbystack.com";
const PAGES: Record<string, [url: string, title: string]> = {
  pricing: [`${SITE}/pricing`, "AI Receptionist Pricing for Small Businesses"],
  selfHosted: [`${SITE}/pricing/self-hosted`, "Self-Hosted AI Receptionist Pricing and Support"],
  calculator: [`${SITE}/missed-call-revenue-calculator`, "Missed Call Revenue Calculator"],
  savings: [`${SITE}/blog/ai-receptionist-savings`, "AI receptionist cost in 2026"],
  phoneSystem: [`${SITE}/blog/ai-phone-system-small-business`, "AI phone system for small business"],
  homeServices: [`${SITE}/solutions/ai-receptionist-for-home-services`, "AI Receptionist for Home Services Businesses"],
  renovation: [`${SITE}/solutions/ai-receptionist-for-renovation-contractors`, "AI Receptionist for Renovation Contractors"],
  afterHours: [`${SITE}/solutions/after-hours-answering-service`, "AI After-Hours Answering Service"],
  salons: [`${SITE}/solutions/ai-receptionist-for-salons-and-spas`, "AI Receptionist for Salons and Spas"],
  phoneAnswering: [`${SITE}/solutions/ai-phone-answering`, "AI Phone Answering Service for Small Businesses"],
  appliance: [`${SITE}/solutions/ai-receptionist-for-appliance-repair`, "AI Receptionist for Appliance Repair Companies"],
  quebec: [`${SITE}/solutions/ai-receptionist-quebec`, "AI Receptionist for Quebec Businesses, in French"],
  dental: [`${SITE}/solutions/ai-receptionist-for-dental-offices`, "Dental AI Receptionist and Answering Service"],
  hvac: [`${SITE}/solutions/ai-receptionist-for-hvac`, "HVAC Answering Service and AI Receptionist"],
  scheduler: [`${SITE}/solutions/ai-appointment-scheduler`, "AI Appointment Setter for Inbound Calls"],
  home: [`${SITE}/`, "AI Receptionist Software for Small Businesses"],
  voices: [`${SITE}/features/voices-and-languages`, "AI Receptionist Voices in 70+ Languages"],
  integrations: [`${SITE}/features/integrations`, "AI Receptionist Integrations: Calendars, Zapier, Webhooks"],
  analytics: [`${SITE}/features/analytics`, "AI Receptionist Analytics"],
  businessDetails: [`${DOCS}/settings/business-details`, "Set your business summary, hours and languages"],
  skill: [`${DOCS}/ai/lobbystack-skill`, "LobbyStack skill for AI agents"],
  requests: [`${DOCS}/api/requests`, "Requests and errors"],
  providers: [`${DOCS}/self-hosting/providers`, "Configure third-party providers"],
  integrationsOverview: [`${DOCS}/integrations/overview`, "Choose an integration"],
};

const PASSAGES: Record<string, [page: keyof typeof PAGES, content: string]> = {
  "pricing-faq": ["pricing", "## Pricing questions\n\n### How does LobbyStack paid pricing work?\n\nStarter is $30/month or $288/year and includes 150 voice minutes each month. Pro is $100/month or $960/year and includes 500 voice minutes each month. Starter voice overage is $0.20/minute."],
  "pricing-free": ["pricing", "### Can I use LobbyStack for free?\n\nYes. Free includes 30 voice minutes, with no credit card. You can test your receptionist before you pay."],
  "pricing-pro": ["pricing", "## Pro\n\n$80/mo\n\nPer month, billed annually\n\n- 500 voice minutes included, then $0.18/min\n- 1 dedicated business number\n- Unlimited agents"],
  "self-hosted-premium": ["selfHosted", "## Premium support\n\n$20/business/mo\n\nPer month, billed annually\n\nEmail answers within 1 business day, with help on setup and every upgrade."],
  "self-hosted-enterprise": ["selfHosted", "## Enterprise support\n\n$80/business/mo\n\nPer month, billed annually\n\nReplies within 4 business hours and a named engineer."],
  "self-hosted-table": ["selfHosted", "included | Not included | Included |\n| Monthly check-in call | Not included | Not included | Included |\n| Spanish and French support | Included | Included | Included |"],
  "calculator-accuracy": ["calculator", "### How accurate is this missed call calculator?\n\nIt's accurate if you know your numbers. It multiplies your missed calls by your conversion rate and your average job value."],
  "savings-per-call": ["savings", "### When per-call plans cost less\n\nWith 6-minute calls, 100 calls use 600 minutes. A plan sold per call then costs less than one sold per minute."],
  "savings-per-minute": ["savings", "### Per minute\n\nMost AI receptionists sell bundles of minutes, and a call costs its length times the minute rate."],
  "savings-own": ["savings", "## What LobbyStack costs, and where it falls short\n\nWe wrote this guide, so our own plans get the same treatment as the others."],
  "phone-system-calls": ["phoneSystem", "### What 40 and 100 calls a month cost\n\nThe table assumes 3 minutes per call: 120 minutes for 40 calls and 300 for 100."],
  "home-services-booked": ["homeServices", "### Will my team see what was booked?\n\nYes. Bookings appear in your Google Calendar, Cal.com or Calendly and in the dashboard, with the caller's details."],
  "renovation-number": ["renovation", "### Can I keep my business number?\n\nYes. Ask your phone provider to forward your number to LobbyStack, for every call or only the ones you miss."],
  "after-hours-morning": ["afterHours", "## Start the morning knowing who called overnight\n\nThe dashboard holds a one-line summary, a transcript and a recording of each call."],
  "after-hours-cost": ["afterHours", "### How much does an after-hours answering service cost?\n\nLobbyStack's Free plan includes 30 voice minutes. Starter costs $30 a month."],
  "salons-number": ["salons", "### Can I keep my salon's phone number?\n\nYes. Forward your current number to LobbyStack, either every call or only the ones you miss."],
  "phone-answering-spam": ["phoneAnswering", "### Does it pick up spam calls?\n\nIt answers them, then hangs up on robocalls and sales pitches. Calls it ends as spam don't count toward your minutes."],
  "phone-answering-cost": ["phoneAnswering", "### How much does AI phone answering cost?\n\nFree includes 30 voice minutes a month. Starter costs $30 a month and Pro $100 a month."],
  "appliance-cost": ["appliance", "### How much does it cost for an appliance repair shop?\n\nLobbyStack's Free plan includes 30 voice minutes. Starter costs $30 a month."],
  "quebec-scheduling": ["quebec", "### Does it work with my scheduling software?\n\nLobbyStack connects directly to Google Calendar, Cal.com and Calendly, and books in French or English."],
  "quebec-english": ["quebec", "### Can it answer in English too?\n\nYes. LobbyStack speaks 70+ languages. It switches to English, or to another language, when the caller does."],
  "dental-what": ["dental", "### What is a dental AI receptionist?\n\nA dental AI receptionist is a voice AI that answers a practice's phone, books cleanings and takes messages."],
  "hvac-on-call": ["hvac", "### What happens if my on-call tech doesn't pick up?\n\nThe caller reaches your tech's voicemail, if that phone has one, and LobbyStack texts you the details."],
  "scheduler-length": ["scheduler", "### The service and its length\n\nEach service has a duration, so a one-hour job gets a one-hour slot."],
  "home-open-source": ["home", "### Is LobbyStack open source?\n\nYes. LobbyStack is an open-source AI receptionist. You can use LobbyStack Cloud or host it yourself."],
  "voices-first-line": ["voices", "## The first line sets the tone\n\nKeep it short and specific. Change it whenever you like, and new calls use it."],
  "voices-switch": ["voices", "### Switch languages mid-call\n\nA caller starts in Spanish or asks for French, and your receptionist answers in that language."],
  "integrations-intro": ["integrations", "Integrations\n\n# Plug LobbyStack into the tools you already use\n\nCalendars, Zapier, webhooks and MCP."],
  "integrations-data": ["integrations", "### Watch the data arrive\n\nEach call, booking, message and new contact shows up in your tools."],
  "analytics-booked": ["analytics", "### Booked value in dollars\n\nLobbyStack adds up the price of each appointment it booked, so you see what the phone brought in."],
  "docs-hours": ["businessDetails", "## Opening hours\n\nSet the hours your business is open. Outside them, the receptionist takes messages."],
  "docs-skill-hours": ["skill", "### Update opening hours\n\nAsk your agent to change this week's hours, and it updates them through the API."],
  "docs-requests": ["requests", "in opening hours, avoid closures and other appointments, and be free on a connected Google Calendar."],
  "docs-providers-integrations": ["providers", "## Optional integrations\n\nCalendars, email and storage each need their own credentials when you host LobbyStack yourself."],
  "docs-providers-live": ["providers", "s data, such as openings or a booking, the voice model asks LobbyStack's worker, which answers with the agent."],
  "docs-integrations-overview": ["integrationsOverview", "Google Calendar, Cal.com and Calendly book appointments. Zapier and webhooks send each call to your other tools."],
};

const passage = (id: string): KnowledgePassage => {
  const [page, content] = PASSAGES[id]!;
  const [sourceUrl, title] = PAGES[page]!;
  // Sequences far apart, so no passage is another's neighbor.
  return { chunkId: id, documentId: page, title, content, sourceUrl, sourceRevision: 1, sequence: Object.keys(PASSAGES).indexOf(id) * 10 };
};

type Lists = { keyword: string[]; semantic: string[]; pricingPages: string[] };

// What each side of the search returns for a question, best first, shaped on
// a real site's results. Questions in French, Spanish and Serbian match no
// English keyword, and their embedding lands beside FAQs about calls and
// phone numbers, so neither side reaches the pricing page.
const call = ["renovation-number", "home-services-booked", "after-hours-morning", "salons-number", "phone-answering-spam", "appliance-cost", "after-hours-cost", "phone-answering-cost", "quebec-english", "calculator-accuracy"];
const pricingPages = ["pricing-faq", "self-hosted-premium", "pricing-pro", "self-hosted-enterprise"];
const QUESTIONS: Record<string, Lists> = {
  "how much does a call cost": {
    keyword: ["calculator-accuracy", "savings-per-call", "savings-per-minute", "phone-system-calls", "appliance-cost", "after-hours-cost", "phone-answering-cost"],
    semantic: ["calculator-accuracy", "savings-per-call", "savings-per-minute", "phone-system-calls", "home-services-booked", "renovation-number", "salons-number", "after-hours-morning"],
    pricingPages: ["self-hosted-premium", "pricing-faq", "self-hosted-enterprise", "pricing-pro"],
  },
  "how much does LobbyStack cost per month": {
    keyword: ["quebec-scheduling", "dental-what", "home-open-source", "savings-own", "appliance-cost", "after-hours-cost"],
    semantic: ["quebec-scheduling", "dental-what", "home-open-source", "savings-own", "pricing-faq", "pricing-free", "phone-answering-cost"],
    pricingPages,
  },
  "combien coûte un appel": { keyword: [], semantic: call, pricingPages: ["self-hosted-premium", "pricing-faq", "self-hosted-enterprise", "pricing-pro"] },
  "¿cuánto cuesta una llamada?": { keyword: [], semantic: ["renovation-number", "home-services-booked", "quebec-scheduling", "after-hours-morning", "salons-number", "phone-answering-cost", "appliance-cost", "phone-answering-spam"], pricingPages },
  "koliko košta poziv": { keyword: [], semantic: ["home-services-booked", "renovation-number", "quebec-scheduling", "salons-number", "after-hours-morning", "after-hours-cost", "appliance-cost", "calculator-accuracy"], pricingPages },
  "do you support Spanish": {
    keyword: ["self-hosted-premium", "self-hosted-table", "self-hosted-enterprise"],
    semantic: ["hvac-on-call", "voices-first-line", "voices-switch", "quebec-english", "dental-what"],
    pricingPages,
  },
  "hours": {
    keyword: ["docs-hours", "self-hosted-enterprise", "docs-skill-hours", "docs-requests"],
    semantic: ["docs-hours", "docs-skill-hours", "analytics-booked", "scheduler-length", "docs-requests"],
    pricingPages,
  },
  "what integrations": {
    keyword: ["integrations-intro", "docs-providers-integrations", "docs-integrations-overview"],
    semantic: ["integrations-intro", "integrations-data", "docs-providers-integrations", "docs-providers-live", "docs-integrations-overview"],
    pricingPages,
  },
};

const dialect = new PgDialect();
let lists: Lists;
let pricingPageReads: number;

beforeEach(() => {
  pricingPageReads = 0;
  mocks.transaction.mockImplementation(async (_db, _actor, callback) => callback({
    execute: async (statement: Parameters<typeof dialect.sqlToQuery>[0]) => {
      const { sql } = dialect.sqlToQuery(statement);
      if (sql.startsWith("SET")) return { rows: [] };
      if (sql.includes("BETWEEN")) return { rows: Object.keys(PASSAGES).map(passage) };
      if (sql.includes("~*")) {
        pricingPageReads += 1;
        return { rows: lists.pricingPages.map(passage) };
      }
      return { rows: (sql.includes("<=>") ? lists.semantic : lists.keyword).map(passage) };
    },
  }));
});

async function search(query: string): Promise<string[]> {
  lists = QUESTIONS[query]!;
  const result = await searchKnowledgeEvidence({ db: {} as never, embeddings: { embed: async () => [[0.1, 0.2]] } }, { businessId: "business", query });
  return result.matches.map(match => match.chunkId);
}

describe("knowledge search on a site with a pricing page", () => {
  it.each(["how much does a call cost", "how much does LobbyStack cost per month", "combien coûte un appel", "¿cuánto cuesta una llamada?", "koliko košta poziv"])("ranks the pricing page in the top three for %s", async (query) => {
    const ranked = await search(query);
    expect(ranked).toHaveLength(6);
    expect(ranked.slice(0, 3).some(id => PASSAGES[id]![0] === "pricing")).toBe(true);
  });

  it.each([
    // A pricing page weighs as any other page here, so the support plans' price cards no longer come first.
    ["do you support Spanish", ["hvac-on-call", "voices-first-line", "voices-switch", "quebec-english", "dental-what", "self-hosted-premium"]],
    ["hours", ["docs-hours", "docs-skill-hours", "docs-requests", "analytics-booked", "scheduler-length", "self-hosted-enterprise"]],
    ["what integrations", ["integrations-intro", "docs-providers-integrations", "docs-integrations-overview", "integrations-data", "docs-providers-live"]],
  ])("ranks %s without lifting or reading the pricing pages", async (query, expected) => {
    expect(await search(query)).toEqual(expected);
    expect(pricingPageReads).toBe(0);
  });
});
