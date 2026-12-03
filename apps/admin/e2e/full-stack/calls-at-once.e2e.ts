import { randomUUID } from "node:crypto";

import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { and, eq, isNull } from "drizzle-orm";

import { agents, createDatabaseClient, productEvents, refusedCallForwards } from "@lobbystack/db";
import { finishLiveCall, startLivePhoneCall } from "@lobbystack/domain";

import navCopy from "../../public/locales/en/nav.json" with { type: "json" };

import { holdNumber, migrator, randomE164, removeFixtures, signUpOwner, twilioSignature, type Migrator } from "../fixtures/full-stack";
import { startThirdParties, type ThirdParties } from "../fixtures/third-parties";

// Free takes 5 calls at once. The sixth call to a Free business is refused
// before the agent answers, Twilio's trunk fails it over to the business's
// transfer number, and the owner sees it in the bell. OpenAI's SIP webhook
// can't reach this server, so the spec records the calls the way that
// webhook does, as the worker's database login, and plays Twilio's failover
// and its report that the forward ended against the real route.

const prefix = "calls-at-once";
const transfer = "+14165550199";
let thirdParties: ThirdParties;
let database: Migrator;
let worker: ReturnType<typeof createDatabaseClient>;

test.beforeAll(async () => { thirdParties = await startThirdParties(); database = migrator(); worker = createDatabaseClient("lobbystack_worker"); });
test.afterAll(async () => { await thirdParties.close(); await Promise.all([database.pool.end(), worker.pool.end()]); });

/** A customer's call reaching the business's number, recorded as OpenAI's webhook records it. */
const ring = (businessId: string, to: string) => startLivePhoneCall({ db: worker.db }, { businessId, sessionId: `rtc_${randomUUID()}`, from: randomE164(), to });

/**
 * Twilio posting to the voice webhook: as the trunk's disaster recovery URL
 * asking where a refused call goes, or, with the `<Dial action>` query, saying
 * a forward ended. Twilio signs the full URL, query included.
 */
async function twilioVoice(request: APIRequestContext, baseURL: string, params: Record<string, string>, query = ""): Promise<string> {
  const path = `/api/webhooks/twilio/voice${query}`;
  const response = await request.post(path, { headers: { "x-twilio-signature": twilioSignature(`${baseURL}${path}`, params) }, form: params });
  expect(response.ok()).toBe(true);
  return await response.text();
}

const bellButton = (page: Page) => page.locator("[data-notification-bell]:visible");

test("a Free business's sixth call at once forwards, and the owner sees it in the bell", async ({ page, request, baseURL }, testInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, prefix);
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    const number = await holdNumber(database, owner.businessId, { carrier: "twilio" });
    await database.db.update(agents).set({ transferNumber: transfer }).where(and(eq(agents.businessId, owner.businessId), eq(agents.isDefault, true)));

    const answered: Array<{ callId: string }> = [];
    for (let index = 0; index < 5; index += 1) answered.push(await ring(owner.businessId, number.e164));
    // The sixth is refused before the agent answers, so the webhook rejects it with SIP 503.
    await expect(ring(owner.businessId, number.e164)).rejects.toMatchObject({ code: "concurrent_call_limit_reached", limit: 5 });
    const refused = { CallSid: `CA${randomUUID().replaceAll("-", "")}`, From: randomE164(), To: number.e164 };
    const forwardEnded = `${baseURL}/api/webhooks/twilio/voice?forwardEnded=${owner.businessId}`;
    expect(await twilioVoice(request, baseURL!, refused)).toBe(`<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeLimit="1800" action="${forwardEnded}" method="POST">${transfer}</Dial></Response>`);
    const [event] = await database.db.select({ properties: productEvents.properties }).from(productEvents).where(and(eq(productEvents.businessId, owner.businessId), eq(productEvents.name, "voice.concurrent_limit_reached")));
    expect(event?.properties).toMatchObject({ channel: "voice", plan: "free_cloud", limit: 5 });

    // The owner sees the refused call, and it opens the plans.
    await page.goto("/");
    await bellButton(page).click();
    const row = page.locator("[data-notification-panel] [data-kind='calls_at_limit']");
    await expect(row).toContainText(navCopy.notifications.kinds.calls_at_limit.title);
    await expect(row).toContainText(navCopy.notifications.kinds.calls_at_limit.line.replace("{{limit}}", "5"));
    await row.click();
    await expect(page).toHaveURL(/\/workspace\/billing$/);

    // The forward counts toward the business's forwards at once until Twilio reports it over.
    const openForwards = async () => await database.db.select({ providerCallId: refusedCallForwards.providerCallId }).from(refusedCallForwards).where(and(eq(refusedCallForwards.businessId, owner.businessId), isNull(refusedCallForwards.endedAt)));
    expect(await openForwards()).toEqual([{ providerCallId: refused.CallSid }]);
    const ended = { ...refused, DialCallSid: `CA${randomUUID().replaceAll("-", "")}`, DialCallStatus: "completed", DialCallDuration: "42" };
    expect(await twilioVoice(request, baseURL!, ended, `?forwardEnded=${owner.businessId}`)).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
    expect(await openForwards()).toEqual([]);

    // Once a call ends, the next one is answered.
    await finishLiveCall({ db: worker.db }, { businessId: owner.businessId, callId: answered[0]!.callId, seconds: 61, end: "caller_finished" });
    await expect(ring(owner.businessId, number.e164)).resolves.toMatchObject({ duplicate: false, blocked: false });
  } finally {
    await removeFixtures(database, { emails, businessIds });
  }
});
