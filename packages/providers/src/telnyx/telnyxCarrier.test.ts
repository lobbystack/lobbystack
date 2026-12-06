import { afterEach, describe, expect, it, vi } from "vitest";

import { createTelephony } from "../telephony/registry";
import { createTelnyxAlertSms, createTelnyxCarrier, telnyxLineType } from "./telnyxCarrier";
import { TelnyxClient } from "./telnyxClient";

type Call = { method: string; url: URL; body: unknown };

/** A fake Telnyx API: each route answers with a function of the request. */
function fakeTelnyx(routes: Record<string, (call: Call) => unknown>) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    const call = { method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const route = routes[`${call.method} ${decodeURIComponent(url.pathname).replace(/^\/v2/, "")}`];
    if (!route) return new Response(JSON.stringify({ errors: [{ code: "10005", title: "Resource not found" }] }), { status: 404 });
    const answer = route(call);
    return answer instanceof Response ? answer : new Response(JSON.stringify(answer), { status: 200 });
  });
  return { client: new TelnyxClient({ apiKey: "KEY", fetch: fetch as typeof globalThis.fetch }), calls };
}

/** Telnyx's answers for making and deleting a number's own SIP connection. */
const connectionRoutes = (id = "nc_1") => ({
  "POST /fqdn_connections": () => ({ data: { id } }),
  "POST /fqdns": () => ({ data: { id: "fq_1" } }),
  [`GET /fqdn_connections/${id}`]: () => ({ data: { id, tags: ["lobbystack-number"] } }),
  [`DELETE /fqdn_connections/${id}`]: () => ({ data: { id } }),
});

const env = { TELNYX_API_KEY: "KEY", APP_BASE_URL: "https://app.example.test", TELNYX_SIP_CONNECTION_ID: "conn_1", OPENAI_PROJECT_ID: "proj_abc", TELNYX_TEXML_APPLICATION_ID: "texml_1", TELNYX_MESSAGING_PROFILE_ID: "mp_1" };

afterEach(() => vi.unstubAllEnvs());

describe("Telnyx numbers", () => {
  it("searches for numbers that take calls and maps their region", async () => {
    const { client, calls } = fakeTelnyx({ "GET /available_phone_numbers": () => ({ data: [
      { phone_number: "+12125550100", region_information: [{ region_type: "rate_center", region_name: "NEW YORK" }, { region_type: "state", region_name: "NY" }], features: [{ name: "voice" }, { name: "sms" }] },
      { phone_number: "+12125550101", features: [{ name: "sms" }] },
    ] }) });
    const inventory = createTelnyxCarrier(env, { client })!.inventory!;
    expect(await inventory.listAvailablePhoneNumbers({ countryCode: "us", kind: "local", areaCode: "212", city: "New York", regionCode: "NY", limit: 50 })).toEqual([{ phoneE164: "+12125550100", locality: "NEW YORK", region: "NY", countryCode: "US", capabilities: { sms: true, voice: true } }]);
    const query = calls[0]!.url.searchParams;
    expect(query.get("filter[country_code]")).toBe("US");
    expect(query.get("filter[phone_number_type]")).toBe("local");
    expect(query.getAll("filter[features][]")).toEqual(["voice"]);
    expect(query.get("filter[national_destination_code]")).toBe("212");
    expect(query.get("filter[administrative_area]")).toBe("NY");
    expect(query.get("filter[limit]")).toBe("20");
    expect(calls[0]!.url.origin).toBe("https://api.telnyx.com");
  });

  it("leaves out numbers whose digits Telnyx masks for an account it hasn't verified", async () => {
    const { client } = fakeTelnyx({ "GET /available_phone_numbers": () => ({ data: [
      { phone_number: "+14353------", features: [{ name: "voice" }, { name: "sms" }] },
      { phone_number: "+12125550100", features: [{ name: "voice" }] },
    ] }) });
    expect((await createTelnyxCarrier(env, { client })!.inventory!.listAvailablePhoneNumbers({ countryCode: "US", kind: "local", limit: 5 })).map((number) => number.phoneE164)).toEqual(["+12125550100"]);
  });

  it("confirms the account by the TeXML application, and refuses when it doesn't answer", async () => {
    const answering = fakeTelnyx({ "GET /texml_applications/texml_1": () => ({ data: { id: "texml_1" } }) });
    await createTelnyxCarrier(env, { client: answering.client })!.inventory!.confirmAccount();
    expect(answering.calls.map((call) => call.url.pathname)).toEqual(["/v2/texml_applications/texml_1"]);
    const silent = fakeTelnyx({});
    await expect(createTelnyxCarrier(env, { client: silent.client })!.inventory!.confirmAccount()).rejects.toMatchObject({ name: "TelnyxApiError", status: 404 });
    await expect(createTelnyxCarrier({ TELNYX_API_KEY: "KEY" }, { client: silent.client })!.inventory!.confirmAccount()).rejects.toThrow("none of them is set");
  });

  describe("the account's own numbers", () => {
    /** Telnyx's /phone_numbers pages: `total` numbers, 250 a page, with `override` changing what one page says. */
    const ownedPages = (total: number, override: (page: number, answer: { data: unknown[]; meta: Record<string, number> }) => unknown = (_page, answer) => answer) => (call: Call) => {
      const page = Number(call.url.searchParams.get("page[number]"));
      const size = Number(call.url.searchParams.get("page[size]"));
      const start = (page - 1) * size;
      const data = Array.from({ length: Math.max(0, Math.min(size, total - start)) }, (_, offset) => ({ id: `pn_${start + offset}`, phone_number: `+1212555${String(start + offset).padStart(4, "0")}`, status: "active" }));
      return override(page, { data, meta: { total_results: total, total_pages: Math.ceil(total / size), page_number: page, page_size: size } });
    };
    const listOwned = (route: (call: Call) => unknown) => {
      const telnyx = fakeTelnyx({ "GET /phone_numbers": route });
      return { calls: telnyx.calls, result: createTelnyxCarrier(env, { client: telnyx.client })!.inventory!.listOwnedPhoneNumbers() };
    };

    it("reads every page, 250 numbers at a time", async () => {
      const { calls, result } = listOwned(ownedPages(503));
      const owned = await result;
      expect(owned.reportedTotal).toBe(503);
      expect(owned.numbers).toHaveLength(503);
      expect(owned.numbers[502]).toEqual({ providerPhoneId: "pn_502", e164: "+12125550502" });
      expect(calls.map((call) => [call.url.searchParams.get("page[number]"), call.url.searchParams.get("page[size]")])).toEqual([["1", "250"], ["2", "250"], ["3", "250"]]);
    });

    it("reads an account with no numbers as an empty list", async () => {
      await expect(listOwned(ownedPages(0)).result).resolves.toEqual({ numbers: [], reportedTotal: 0 });
    });

    it("throws when a page fails", async () => {
      await expect(listOwned(ownedPages(503, (page, answer) => (page === 2 ? new Response(JSON.stringify({ errors: [{ code: "10007" }] }), { status: 500 }) : answer))).result).rejects.toMatchObject({ name: "TelnyxApiError", status: 500 });
    });

    it.each([
      ["a short page before the last", (page: number, answer: { data: unknown[]; meta: Record<string, number> }) => (page === 1 ? { ...answer, data: answer.data.slice(1) } : answer), "short of 250"],
      ["a total that changes between pages", (page: number, answer: { data: unknown[]; meta: Record<string, number> }) => (page === 2 ? { ...answer, meta: { ...answer.meta, total_results: 504 } } : answer), "changed while Telnyx listed them"],
      ["fewer numbers than the reported total", (page: number, answer: { data: unknown[]; meta: Record<string, number> }) => (page === 3 ? { ...answer, data: answer.data.slice(1) } : answer), "reported 503"],
      ["a page without its paging", (page: number, answer: { data: unknown[]; meta: Record<string, number> }) => (page === 2 ? { data: answer.data } : answer), "without its data or paging"],
      ["the wrong page", (page: number, answer: { data: unknown[]; meta: Record<string, number> }) => (page === 2 ? { ...answer, meta: { ...answer.meta, page_number: 1 } } : answer), "without its data or paging"],
      ["a number listed twice", (page: number, answer: { data: unknown[]; meta: Record<string, number> }) => (page === 2 ? { ...answer, data: [{ id: "pn_0", phone_number: "+12125550000" }, ...answer.data.slice(1)] } : answer), "twice"],
    ])("throws on %s, rather than return part of the list", async (_name, override, message) => {
      await expect(listOwned(ownedPages(503, override)).result).rejects.toThrow(message);
    });
  });

  it("prices a kind of number from what Telnyx offers, in US cents", async () => {
    const { client } = fakeTelnyx({ "GET /available_phone_numbers": () => ({ data: [{ phone_number: "+12125550100", cost_information: { monthly_cost: "1.00", currency: "USD" } }] }) });
    expect(await createTelnyxCarrier(env, { client })!.inventory!.getPhoneNumberMonthlyPrice({ countryCode: "US", kind: "local" })).toEqual({ monthlyCents: 100 });
    const euro = fakeTelnyx({ "GET /available_phone_numbers": () => ({ data: [{ phone_number: "+447700900123", cost_information: { monthly_cost: "2.00", currency: "EUR" } }] }) });
    await expect(createTelnyxCarrier(env, { client: euro.client })!.inventory!.getPhoneNumberMonthlyPrice({ countryCode: "GB", kind: "mobile" })).rejects.toThrow("not US dollars");
  });

  it("orders a number onto a SIP connection of its own and the messaging profile, waits for the order, then finds the number's id", async () => {
    let checks = 0;
    const { client, calls } = fakeTelnyx({
      ...connectionRoutes(),
      "POST /number_orders": () => ({ data: { id: "ord_1", status: "pending" } }),
      "GET /number_orders/ord_1": () => ({ data: { id: "ord_1", status: ++checks < 2 ? "pending" : "success" } }),
      "GET /phone_numbers": () => ({ data: [{ id: "pn_other", phone_number: "+122125550100" }, { id: "pn_1", phone_number: "+12125550100", connection_id: "nc_1" }] }),
    });
    const carrier = createTelnyxCarrier({ ...env, TELNYX_GB_REQUIREMENT_GROUP_ID: "rg_gb" }, { client, sleep: async () => undefined, orderPoll: { intervalMs: 0, attempts: 5 } })!;
    expect(await carrier.inventory!.purchasePhoneNumber({ e164: "+12125550100", countryCode: "US", kind: "local", label: "LobbyStack b1" })).toEqual({ providerPhoneId: "pn_1", e164: "+12125550100", carrierConnectionId: "nc_1" });
    expect(calls[0]!.body).toEqual({ connection_name: "LobbyStack +12125550100", transport_protocol: "TLS", encrypted_media: "SRTP", inbound: { codecs: ["OPUS", "G711U", "G711A"], sip_compact_headers_enabled: false }, tags: ["lobbystack-number"] });
    expect(calls[1]!.body).toEqual({ connection_id: "nc_1", fqdn: "sip.api.openai.com", port: 5061, dns_record_type: "a" });
    expect(calls[2]!.body).toEqual({ phone_numbers: [{ phone_number: "+12125550100" }], connection_id: "nc_1", messaging_profile_id: "mp_1", customer_reference: "LobbyStack b1" });
    expect(calls.at(-1)!.url.searchParams.get("filter[phone_number]")).toBe("12125550100");
    await carrier.inventory!.purchasePhoneNumber({ e164: "+447700900123", countryCode: "GB", kind: "mobile", label: "x" }).catch(() => undefined);
    expect(calls.find((call) => call.method === "POST" && (call.body as { phone_numbers?: Array<{ requirement_group_id?: string }> }).phone_numbers?.[0]!.requirement_group_id === "rg_gb")).toBeDefined();
  });

  it("refuses to order without the country's requirement group, and reports a failed order as unavailable", async () => {
    const { client, calls } = fakeTelnyx({ ...connectionRoutes(), "POST /number_orders": () => ({ data: { id: "ord_2", status: "failure", connection_id: "nc_1", requirements_met: true, phone_numbers: [{ phone_number: "+12125550100", status: "failure", requirements_met: true }] } }) });
    const inventory = createTelnyxCarrier(env, { client })!.inventory!;
    await expect(inventory.purchasePhoneNumber({ e164: "+61491570006", countryCode: "AU", kind: "mobile", label: "x" })).rejects.toThrow("TELNYX_AU_REQUIREMENT_GROUP_ID is required");
    expect(calls).toHaveLength(0);
    const failure = await inventory.purchasePhoneNumber({ e164: "+12125550100", countryCode: "US", kind: "local", label: "x" }).catch((error: unknown) => error);
    expect(inventory.isNumberUnavailableError(failure)).toBe(true);
    // The connection made for a number that wasn't sold goes too.
    expect(calls.some((call) => call.method === "DELETE" && call.url.pathname === "/v2/fqdn_connections/nc_1")).toBe(true);
  });

  it("gives up waiting on an order still pending, so the claim can be checked", async () => {
    const { client } = fakeTelnyx({ ...connectionRoutes(), "POST /number_orders": () => ({ data: { id: "ord_3", status: "pending" } }), "GET /number_orders/ord_3": () => ({ data: { id: "ord_3", status: "pending" } }) });
    const inventory = createTelnyxCarrier(env, { client, sleep: async () => undefined, orderPoll: { intervalMs: 0, attempts: 2 } })!.inventory!;
    await expect(inventory.purchasePhoneNumber({ e164: "+12125550100", countryCode: "US", kind: "local", label: "x" })).rejects.toMatchObject({ name: "NumberOrderPendingError", orderId: "ord_3" });
  });

  it("checks a pending order again instead of placing another", async () => {
    const { client, calls } = fakeTelnyx({
      "GET /number_orders/ord_3": () => ({ data: { id: "ord_3", status: "success" } }),
      "GET /phone_numbers": () => ({ data: [{ id: "pn_3", phone_number: "+447700900123" }] }),
    });
    const inventory = createTelnyxCarrier(env, { client, sleep: async () => undefined })!.inventory!;
    expect(await inventory.purchasePhoneNumber({ e164: "+447700900123", countryCode: "GB", kind: "local", label: "x", pendingOrderId: "ord_3" })).toEqual({ providerPhoneId: "pn_3", e164: "+447700900123" });
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("keeps the status of an error whose body isn't JSON", async () => {
    const fetch = vi.fn(async () => new Response("<html>Bad Gateway</html>", { status: 502 }));
    const html = new TelnyxClient({ apiKey: "KEY", fetch: fetch as typeof globalThis.fetch });
    await expect(createTelnyxCarrier(env, { client: html })!.inventory!.releasePhoneNumber({ providerPhoneId: "pn_1" })).rejects.toMatchObject({ name: "TelnyxApiError", status: 502 });
    // Only the TeXML application answers, which confirms the account.
    const notFound = new TelnyxClient({ apiKey: "KEY", fetch: (async (input: URL | RequestInfo) => String(input).includes("/texml_applications/texml_1") ? new Response(JSON.stringify({ data: { id: "texml_1" } })) : new Response("Not Found", { status: 404 })) as typeof globalThis.fetch });
    await expect(createTelnyxCarrier(env, { client: notFound })!.inventory!.releasePhoneNumber({ providerPhoneId: "pn_gone" })).rejects.toMatchObject({ name: "CarrierNumberMissingError", cause: expect.objectContaining({ status: 404 }) });
  });

  it("releases a number and the SIP connection it had to itself, but never a shared one", async () => {
    const { client, calls } = fakeTelnyx({
      ...connectionRoutes(),
      "GET /phone_numbers/pn_1": () => ({ data: { id: "pn_1", phone_number: "+12125550100", connection_id: "nc_1" } }),
      "DELETE /phone_numbers/pn_1": () => ({ data: {} }),
      "GET /phone_numbers/pn_2": () => ({ data: { id: "pn_2", phone_number: "+12125550101", connection_id: "conn_1" } }),
      "DELETE /phone_numbers/pn_2": () => ({ data: {} }),
      "GET /fqdn_connections/conn_1": () => ({ data: { id: "conn_1", tags: [] } }),
    });
    const inventory = createTelnyxCarrier(env, { client })!.inventory!;
    await inventory.releasePhoneNumber({ providerPhoneId: "pn_1" });
    await inventory.releasePhoneNumber({ providerPhoneId: "pn_2" });
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.url.pathname)).toEqual(["/v2/phone_numbers/pn_1", "/v2/fqdn_connections/nc_1", "/v2/phone_numbers/pn_2"]);
  });

  it("gives a number's connection the outbound profile that transfers dial through", async () => {
    const { client, calls } = fakeTelnyx({
      ...connectionRoutes(),
      "PATCH /fqdn_connections/nc_1": () => ({ data: {} }),
      "POST /number_orders": () => ({ data: { id: "ord_4", status: "success" } }),
      "GET /phone_numbers": () => ({ data: [{ id: "pn_4", phone_number: "+12125550100", connection_id: "nc_1" }] }),
    });
    await createTelnyxCarrier({ ...env, TELNYX_OUTBOUND_VOICE_PROFILE_ID: "ovp_1" }, { client })!.inventory!.purchasePhoneNumber({ e164: "+12125550100", countryCode: "US", kind: "local", label: "x" });
    expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({ outbound: { fqdn_authentication_method: "ip-authentication", outbound_voice_profile_id: "ovp_1" } });
  });

  it("reports a number Telnyx no longer has as missing, whether released or routed", async () => {
    const { client } = fakeTelnyx({ "GET /texml_applications/texml_1": () => ({ data: { id: "texml_1" } }) });
    const carrier = createTelnyxCarrier(env, { client })!;
    const missing = { name: "CarrierNumberMissingError", carrier: "telnyx", providerPhoneId: "pn_gone" };
    await expect(carrier.inventory!.releasePhoneNumber({ providerPhoneId: "pn_gone" })).rejects.toMatchObject(missing);
    await expect(carrier.routing!.routeNumber({ providerPhoneId: "pn_gone", mode: "receptionist", carrierConnectionId: "nc_1" })).rejects.toMatchObject(missing);
    await expect(carrier.routing!.routeNumber({ providerPhoneId: "pn_gone", mode: "fallback" })).rejects.toMatchObject(missing);
  });

  it("calls a number missing only once the account answers for the TeXML application", async () => {
    const { client, calls } = fakeTelnyx({ "GET /texml_applications/texml_1": () => ({ data: { id: "texml_1" } }) });
    const carrier = createTelnyxCarrier(env, { client })!;
    await expect(carrier.inventory!.releasePhoneNumber({ providerPhoneId: "pn_gone" })).rejects.toMatchObject({ name: "CarrierNumberMissingError" });
    await expect(carrier.routing!.routeNumber({ providerPhoneId: "pn_other", mode: "fallback" })).rejects.toMatchObject({ name: "CarrierNumberMissingError", providerPhoneId: "pn_other" });
    // The confirmation holds for a while, so the second number doesn't check again.
    expect(calls.filter((call) => call.url.pathname === "/v2/texml_applications/texml_1")).toHaveLength(1);
  });

  it.each([
    ["answers 404, as for another account's key", () => new Response(JSON.stringify({ errors: [{ code: "10005", title: "Resource not found" }] }), { status: 404 })],
    ["answers 401", () => new Response(JSON.stringify({ errors: [{ code: "10009", title: "Authentication failed" }] }), { status: 401 })],
    ["can't be reached", () => { throw new TypeError("fetch failed"); }],
  ])("doesn't call a number missing when the TeXML application %s", async (_label, answer) => {
    const { client } = fakeTelnyx({ "GET /texml_applications/texml_1": answer });
    const carrier = createTelnyxCarrier(env, { client })!;
    const unconfirmed = { name: "CarrierAccountUnconfirmedError", carrier: "telnyx", providerPhoneId: "pn_gone", message: expect.stringContaining("TELNYX_TEXML_APPLICATION_ID") };
    await expect(carrier.inventory!.releasePhoneNumber({ providerPhoneId: "pn_gone" })).rejects.toMatchObject(unconfirmed);
    await expect(carrier.routing!.routeNumber({ providerPhoneId: "pn_gone", mode: "fallback" })).rejects.toMatchObject(unconfirmed);
  });

  it("confirms the account through the outbound voice or messaging profile without a TeXML application", async () => {
    const { client, calls } = fakeTelnyx({ "GET /outbound_voice_profiles/ovp_1": () => ({ data: { id: "ovp_1" } }) });
    const withProfile = createTelnyxCarrier({ ...env, TELNYX_TEXML_APPLICATION_ID: "", TELNYX_OUTBOUND_VOICE_PROFILE_ID: "ovp_1" }, { client })!;
    await expect(withProfile.inventory!.releasePhoneNumber({ providerPhoneId: "pn_gone" })).rejects.toMatchObject({ name: "CarrierNumberMissingError" });
    expect(calls.at(-1)!.url.pathname).toBe("/v2/outbound_voice_profiles/ovp_1");
    // The messaging profile in env isn't on this fake account.
    const withMessaging = createTelnyxCarrier({ ...env, TELNYX_TEXML_APPLICATION_ID: "" }, { client })!;
    await expect(withMessaging.inventory!.releasePhoneNumber({ providerPhoneId: "pn_gone" })).rejects.toMatchObject({ name: "CarrierAccountUnconfirmedError", message: expect.stringContaining("TELNYX_MESSAGING_PROFILE_ID") });
    const withNothing = createTelnyxCarrier({ ...env, TELNYX_TEXML_APPLICATION_ID: "", TELNYX_MESSAGING_PROFILE_ID: "" }, { client })!;
    await expect(withNothing.inventory!.releasePhoneNumber({ providerPhoneId: "pn_gone" })).rejects.toMatchObject({ name: "CarrierAccountUnconfirmedError" });
  });

  it("doesn't call a number missing when only its connection is", async () => {
    const { client } = fakeTelnyx({ "GET /phone_numbers/pn_1": () => ({ data: { id: "pn_1", phone_number: "+12125550100", connection_id: null } }) });
    await expect(createTelnyxCarrier(env, { client })!.routing!.routeNumber({ providerPhoneId: "pn_1", mode: "receptionist" })).rejects.toMatchObject({ name: "TelnyxApiError", status: 404 });
  });
});

describe("Telnyx routing", () => {
  it("puts a number on its own SIP connection with the project as its translated number and a forward for refused calls", async () => {
    const { client, calls } = fakeTelnyx({ ...connectionRoutes(), "GET /phone_numbers/pn_1": () => ({ data: { id: "pn_1", phone_number: "+12125550100", connection_id: "conn_1" } }), "PATCH /phone_numbers/pn_1": () => ({ data: {} }), "PATCH /phone_numbers/pn_1/voice": () => ({ data: {} }) });
    const routing = createTelnyxCarrier(env, { client })!.routing!;
    expect(routing.forwardsRefusedCalls).toBe(true);
    // A number still on the shared connection gets one of its own.
    expect(await routing.routeNumber({ providerPhoneId: "pn_1", mode: "receptionist", refusedCallsForwardTo: "+14165550134" })).toEqual({ target: "sip-connection:nc_1", carrierConnectionId: "nc_1" });
    expect(calls.filter((call) => call.method === "PATCH").map((call) => [call.url.pathname, call.body])).toEqual([
      ["/v2/phone_numbers/pn_1", { connection_id: "nc_1" }],
      ["/v2/phone_numbers/pn_1/voice", { translated_number: "proj_abc", translated_number_config: "ignore_for_to_header", call_forwarding: { call_forwarding_enabled: true, forwards_to: "+14165550134", forwarding_type: "on-failure" } }],
    ]);
    // One that has its connection keeps it.
    calls.length = 0;
    expect(await routing.routeNumber({ providerPhoneId: "pn_1", mode: "receptionist", carrierConnectionId: "nc_9" })).toEqual({ target: "sip-connection:nc_9", carrierConnectionId: "nc_9" });
    expect(calls.some((call) => call.url.pathname === "/v2/fqdn_connections")).toBe(false);
  });

  it("moves a number to the TeXML application for the fallback, with forwarding off first", async () => {
    const { client, calls } = fakeTelnyx({ "PATCH /phone_numbers/pn_1": () => ({ data: {} }), "PATCH /phone_numbers/pn_1/voice": () => ({ data: {} }) });
    expect(await createTelnyxCarrier(env, { client })!.routing!.routeNumber({ providerPhoneId: "pn_1", mode: "fallback" })).toEqual({ target: "https://app.example.test/api/webhooks/telnyx/voice" });
    expect(calls.map((call) => [call.url.pathname, call.body])).toEqual([
      ["/v2/phone_numbers/pn_1/voice", { translated_number: "", call_forwarding: { call_forwarding_enabled: false } }],
      ["/v2/phone_numbers/pn_1", { connection_id: "texml_1" }],
    ]);
  });

  it("says what's missing before a number can reach GPT-Live", () => {
    expect(createTelnyxCarrier({ TELNYX_API_KEY: "KEY" })!.routing!.missingSetup()).toMatch(/OPENAI_PROJECT_ID/);
    expect(createTelnyxCarrier(env)!.routing!.missingSetup()).toBeUndefined();
  });
});

describe("Telnyx texts, Verify, Lookup and call cost", () => {
  it("sends a text with its status webhook and reads its price later", async () => {
    const { client, calls } = fakeTelnyx({
      "POST /messages": () => ({ data: { id: "msg_1" } }),
      "GET /detail_records": () => ({ data: [{ id: "msg_1", parts: 1, cost: "0.0040", currency: "USD" }] }),
    });
    const sms = createTelnyxCarrier(env, { client })!.sms!;
    const statusCallback = sms.statusCallbackUrl({ messageId: "m1" });
    expect(statusCallback).toBe("https://app.example.test/api/webhooks/telnyx/status?messageId=m1");
    expect(await sms.sendSms({ to: "+14165550134", from: "+12125550100", body: "Hi", ...(statusCallback ? { statusCallback } : {}) })).toEqual({ providerMessageId: "msg_1" });
    expect(calls[0]!.body).toEqual({ from: "+12125550100", to: "+14165550134", text: "Hi", webhook_url: statusCallback });
    expect(await sms.getMessagePricing({ providerMessageId: "msg_1" })).toEqual({ providerPrice: 0.004, providerPriceUnit: "usd", providerCostUsd: 0.004, providerNumSegments: 1 });
  });

  it("verifies a phone with the verify profile", async () => {
    const { client, calls } = fakeTelnyx({
      "POST /verifications/sms": () => ({ data: { id: "ver_1", status: "pending" } }),
      "POST /verifications/by_phone_number/+14165550134/actions/verify": (call) => ({ data: { phone_number: "+14165550134", response_code: (call.body as { code: string }).code === "12345" ? "accepted" : "rejected" } }),
    });
    expect(createTelnyxCarrier(env, { client })!.verifier).toBeUndefined();
    const verifier = createTelnyxCarrier({ ...env, TELNYX_VERIFY_PROFILE_ID: "vp_1" }, { client })!.verifier!;
    expect(await verifier.sendCode({ to: "+14165550134", locale: "fr" })).toEqual({ sid: "ver_1" });
    expect(calls[0]!.body).toEqual({ phone_number: "+14165550134", verify_profile_id: "vp_1" });
    expect(await verifier.checkCode({ to: "+14165550134", code: "12345" })).toBe("approved");
    expect(await verifier.checkCode({ to: "+14165550134", code: "00000" })).toBe("pending");
    expect(calls[1]!.url.pathname).toBe("/v2/verifications/by_phone_number/%2B14165550134/actions/verify");
  });

  it("maps Number Lookup's carrier type to the line types the phone step checks", async () => {
    const { client, calls } = fakeTelnyx({ "GET /number_lookup/+14165550134": () => ({ data: { carrier: { type: "voip" } } }) });
    expect(await createTelnyxCarrier(env, { client })!.lineTypes!.lookupLineType("+14165550134")).toBe("nonFixedVoip");
    expect(calls[0]!.url.searchParams.get("type")).toBe("carrier");
    expect(["mobile", "fixed line", "fixed line or mobile", "toll free", "personal number", "satellite"].map(telnyxLineType)).toEqual(["mobile", "landline", "unknown", "tollFree", "personal", null]);
  });

  it("pages back through a busy account's records until they start before the call", async () => {
    const near = new Date("2026-10-29T12:00:00Z");
    const later = (index: number) => ({ id: `cdr_later_${index}`, started_at: new Date(near.getTime() + 600_000 - index * 1_000).toISOString(), cost: "0.5", currency: "USD", cli: "15145550000", connection_id: "conn_1" });
    const { client, calls } = fakeTelnyx({ "GET /detail_records": (call) => {
      const page = Number(call.url.searchParams.get("page[number]"));
      if (page === 1) return { data: Array.from({ length: 50 }, (_, index) => later(index)) };
      if (page === 2) return { data: [{ id: "cdr_1", started_at: "2026-10-29T12:00:02Z", cost: "0.01", currency: "USD", cli: "14165550134", connection_id: "conn_1" }, { id: "cdr_old", started_at: "2026-10-29T11:00:00Z", cost: "0.5", currency: "USD", cli: "14165550134", connection_id: "conn_1" }] };
      throw new Error("read past the call's window");
    } });
    expect(await createTelnyxCarrier(env, { client })!.callCost!.findLiveCallCost!({ from: "+14165550134", near })).toMatchObject({ providerCallId: "cdr_1" });
    expect(calls).toHaveLength(2);
  });

  it("prices a GPT-Live call from the closest SIP trunking record for the caller on our connection", async () => {
    const near = new Date("2026-10-29T12:00:00Z");
    const { client } = fakeTelnyx({ "GET /detail_records": () => ({ data: [
      { id: "cdr_other_connection", started_at: "2026-10-29T12:00:01Z", cost: "0.5", currency: "USD", cli: "14165550134", connection_id: "conn_9" },
      { id: "cdr_far", started_at: "2026-10-29T11:50:00Z", cost: "0.5", currency: "USD", cli: "14165550134", connection_id: "conn_1" },
      { id: "cdr_1", started_at: "2026-10-29T12:00:02Z", cost: "0.0123", currency: "USD", cli: "14165550134", connection_id: "conn_1" },
    ] }) });
    expect(await createTelnyxCarrier(env, { client })!.callCost!.findLiveCallCost!({ from: "+14165550134", near })).toEqual({ providerCallId: "cdr_1", providerPrice: 0.0123, providerPriceUnit: "usd", providerCostUsd: 0.0123 });
  });

  it("sends the shared sender's texts only from the shared sender", async () => {
    const { client } = fakeTelnyx({ "POST /messages": () => ({ data: { id: "msg_2" } }) });
    const alert = createTelnyxAlertSms({ ...env, TELEPHONY_ALERT_SMS_FROM: "+18885550100" }, client)!;
    expect(await alert.sendSms({ to: "+14165550134", from: "+18885550100", body: "x" })).toEqual({ providerMessageId: "msg_2" });
    expect(() => alert.sendSms({ to: "+14165550134", from: "+12125550100", body: "x" })).toThrow("cannot use another number");
  });

  it("routes a mixed deployment: Telnyx for US numbers and Verify, Twilio for the rest", () => {
    const telephony = createTelephony({ ...env, TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "t", TELNYX_VERIFY_PROFILE_ID: "vp_1", TELEPHONY_NUMBERS: "US:telnyx,*:twilio", TELEPHONY_VERIFY: "telnyx" });
    expect(telephony.numbersCarrier("US")).toBe("telnyx");
    expect(telephony.numbersCarrier("CA")).toBe("twilio");
    expect(telephony.verifier?.carrier).toBe("telnyx");
    expect(telephony.lineTypes?.carrier).toBe("twilio");
    expect(telephony.forNumber("telnyx")?.sms?.carrier).toBe("telnyx");
  });
});
