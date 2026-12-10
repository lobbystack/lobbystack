import { beforeEach, describe, expect, it, vi } from "vitest";

const telemetry = vi.hoisted(() => ({ emitInfoLog: vi.fn(), emitWarnLog: vi.fn() }));
vi.mock("@lobbystack/telemetry/node", async (importOriginal) => ({ ...await importOriginal<object>(), ...telemetry }));

import { logStartupConfig, startupConfig, startupConfigAttributes } from "./startupConfig";

// Real-looking values for every setting the line reads. None may show up in
// the output, in whole or in part. Each is split in two so secret scanners
// don't take the source for a leaked key.
const SECRETS: Record<string, string> = {
  TWILIO_ACCOUNT_SID: ["AC8f3e2b1d9c7a6f5", "e4d3c2b1a0f9e8d7c"].join(""),
  TWILIO_AUTH_TOKEN: ["f1e2d3c4b5a69788", "a7b6c5d4e3f2a1b0"].join(""),
  TWILIO_SIP_TRUNK_SID: ["TKq7Rz2Wv8Ny4Lm", "6Px1Js9Hd3Gf5Bc0"].join(""),
  TWILIO_VERIFY_SERVICE_SID: ["VAy6Tu3Io9Pa2Sd", "5Fg8Hj1Kl4Zx7Cv0"].join(""),
  TWILIO_REGULATORY_EMAIL: ["rq7zx-box@qzw", "xecrv.example"].join(""),
  TELNYX_API_KEY: ["KEY018F2A9C7D3E4B5A6", "978Q_zRkWmVnLpTsYuXo"].join(""),
  TELNYX_PUBLIC_KEY: ["Wq3+Hk9/Jd7Zr2Lp5", "Vx8Nb4Mc6Gt1Fy0Ee="].join(""),
  TELNYX_OUTBOUND_VOICE_PROFILE_ID: ["239481765", "0293847561"].join(""),
  TELNYX_TEXML_APPLICATION_ID: ["918273645", "0918273645"].join(""),
  TELNYX_TEXML_WEBHOOK_SECRET: ["tx_Bq9Wz4R", "k7Yp2Mv6Nc3"].join(""),
  TELNYX_MESSAGING_PROFILE_ID: ["40017f3a-9bd2-4c6e", "-8a15-e2f07c93d4b8"].join(""),
  TELNYX_VERIFY_PROFILE_ID: ["49000182-7c3b-4fd1", "-9e0a-6b25d8c4f713"].join(""),
  OPENAI_PROJECT_ID: ["proj_Hx7Kq2", "Wm9Zr4Lt6Vy"].join(""),
  OPENAI_API_KEY: ["sk-proj-Jw8Qn3Xb6", "Rv1Ty5Mk9Pz2Lc7Hd"].join(""),
  NUMBER_TRIAL_MARK_SECRET: ["Gk4Vn8Rq2Wx6Zt9Y", "m3Lp7Jb5Hc1Df0Sa"].join(""),
  SMTP_HOST: ["smtp.qzv8r", "ly.example"].join(""),
  SMTP_PASSWORD: ["Pw7Hy3Nm", "9Kq2Xz6Vb"].join(""),
  FIRECRAWL_API_KEY: ["fc-8d2e7a1b", "9c4f3e6d5a0b"].join(""),
  POLAR_ACCESS_TOKEN: ["polar_oat_Mz4", "Xq8Kw2Vr7Ny3Jp"].join(""),
  POLAR_ORGANIZATION_ID: ["e7c41a2d-5b39-4f80", "-a6d2-91c3b7f0e548"].join(""),
  STRIPE_CONNECT_SECRET_KEY: ["sk_live_51Hq8", "ZvKw3Ry7Tp2Nm"].join(""),
  STRIPE_CONNECT_WEBHOOK_SECRET: ["whsec_Lx5Qz", "9Wv3Ky8Rn2Bt"].join(""),
  TURNSTILE_SECRET_KEY: ["0x4AAAAAAAb", "Q7zWk3Nv9Ym"].join(""),
  TWILIO_FR_BUNDLE_SID: ["BUa1Qz8Wx3Ec", "7Rv5Tb9Yn2Um"].join(""),
  TWILIO_ES_BUNDLE_SID: ["BUk4Lo6Pi8Ju", "1Hy3Gt5Fr7De"].join(""),
  TELNYX_GB_REQUIREMENT_GROUP_ID: ["6b1f9d2e-0c47-4a83", "-b5e9-3d7a2c8f1e64"].join(""),
  TELEPHONY_ALERT_SMS_FROM: ["+1438", "5550172"].join(""),
  TWILIO_ALERT_SMS_FROM: ["+1514", "5550193"].join(""),
  AI_EMBEDDING_API_KEY: ["sk-emb-Qx4Wn7", "Ry2Kp9Tz5Lv"].join(""),
  AI_EMBEDDING_BASE_URL: ["https://embq7", "zx.example/v1"].join(""),
  S3_ENDPOINT: ["https://s3hq", "7zp.example"].join(""),
  S3_REGION: ["ca-centr", "q7-9"].join(""),
  S3_BUCKET: ["lsbucke", "t-hq7zp"].join(""),
  S3_ACCESS_KEY_ID: ["AKIAQZ7W3R", "8T2Y6U4I1O"].join(""),
  S3_SECRET_ACCESS_KEY: ["wJr8Xq2Lz7Vn4Kb9", "Ty3Mp6Hd1Fc5Gs0Ea"].join(""),
};

// PostHog Logs replaces the value of any attribute whose name contains one of
// these, case-insensitive: https://posthog.com/docs/logs/pii-scrubbing
const POSTHOG_REDACTED_KEY_PARTS = ["password", "secret", "token", "authorization", "cookie", "credential", "apikey", "api_key", "access_token", "refresh_token", "bearer", "email"];

const ROUTING = {
  DEPLOYMENT_MODE: "cloud",
  NODE_ENV: "production",
  TELEPHONY_NUMBERS: "ES:telnyx,IT:telnyx,*:twilio",
  TELEPHONY_VERIFY: "twilio",
  NUMBER_REGISTRATION_COUNTRIES: "FR,ES",
};

beforeEach(() => {
  telemetry.emitInfoLog.mockClear();
  telemetry.emitWarnLog.mockClear();
});

describe("startupConfig", () => {
  it("never prints a setting's value, or any part of one", () => {
    for (const service of ["admin", "worker"] as const) {
      const { summary, warning } = startupConfig(service, { version: "abc123", env: { ...ROUTING, ...SECRETS } });
      // The field names, such as "polar", may share letters with a value's prefix; everything else must not.
      const output = [JSON.stringify(summary), JSON.stringify(warning), JSON.stringify(startupConfigAttributes(summary))].join("\n").replace(/\\?"[A-Za-z]+\\?":/g, "");
      for (const [name, value] of Object.entries(SECRETS)) {
        for (let start = 0; start + 4 <= value.length; start += 1) {
          const piece = value.slice(start, start + 4);
          expect(output, `${name} leaked "${piece}"`).not.toContain(piece);
        }
      }
    }
  });

  it("lists the routing, the countries and the features, and warns about nothing when all is set", () => {
    const { summary, warning } = startupConfig("worker", { version: "abc123", env: { ...ROUTING, ...SECRETS } });
    expect(summary).toMatchObject({
      service: "worker",
      version: "abc123",
      deploymentMode: "cloud",
      carriers: { twilio: true, telnyx: true },
      routing: { numbers: { ES: "telnyx", IT: "telnyx", "*": "twilio" }, verify: "twilio", lookup: "twilio", alertSms: "twilio" },
      registrationCountries: ["FR", "ES"],
    });
    expect(summary.missing).toEqual({});
    expect(warning).toBeNull();
  });

  it("reports only the features each app reads", () => {
    const env = { ...ROUTING, ...SECRETS };
    expect(startupConfig("admin", { version: "v", env }).summary.features).toEqual({ embeddings: true, rerank: "responses:gpt-5.4-nano", polar: true, stripeConnect: true, turnstile: true, objectStorage: true });
    expect(startupConfig("worker", { version: "v", env }).summary.features).toEqual({ email: true, embeddings: true, rerank: "responses:gpt-5.4-nano", firecrawl: true, polar: true, stripeConnect: true, objectStorage: true });
    expect(startupConfig("admin", { version: "v", env: {} }).summary.features).toEqual({ embeddings: false, rerank: false, polar: false, stripeConnect: false, turnstile: false, objectStorage: false });
  });

  it("names the reranker, or says reranking is off", () => {
    expect(startupConfig("admin", { version: "v", env: { ...ROUTING, ...SECRETS, AI_RERANK_PROVIDER: "off" } }).summary.features.rerank).toBe(false);
    expect(startupConfig("admin", { version: "v", env: { ...ROUTING, ...SECRETS, AI_RERANK_MODEL: "gpt-5.4-mini" } }).summary.features.rerank).toBe("responses:gpt-5.4-mini");
  });

  it("names each missing setting with the app it belongs on, and only the ones this app reads", () => {
    const env = { ...ROUTING, TWILIO_ACCOUNT_SID: SECRETS.TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN: SECRETS.TWILIO_AUTH_TOKEN };
    const admin = startupConfig("admin", { version: "v", env });
    // A listed country whose carrier has no credentials stays in the line, so the warning can name it.
    expect(admin.summary.registrationCountries).toEqual(["FR", "ES"]);
    expect(admin.warning?.carriersUnconfigured).toEqual({ "numbers:ES": "telnyx", "numbers:IT": "telnyx", "registration:ES": "telnyx" });
    expect(admin.summary.missing["numbers:ES"]).toEqual(["TELNYX_API_KEY (admin, worker)", "OPENAI_PROJECT_ID (admin, worker)", "TELNYX_PUBLIC_KEY (admin)", "TELNYX_TEXML_WEBHOOK_SECRET (admin)"]);
    expect(admin.summary.missing["numbers:FR"]).toBeUndefined();
    expect(admin.summary.missing["registration:FR"]).toEqual(["TWILIO_REGULATORY_EMAIL (admin)"]);
    expect(admin.summary.missing.verify).toEqual(["TWILIO_VERIFY_SERVICE_SID (admin)"]);
    expect(admin.summary.missing.numberTrials).toEqual(["NUMBER_TRIAL_MARK_SECRET (admin)"]);

    const worker = startupConfig("worker", { version: "v", env });
    expect(worker.summary.missing["numbers:ES"]).toEqual(["TELNYX_API_KEY (admin, worker)", "OPENAI_PROJECT_ID (admin, worker)", "TELNYX_OUTBOUND_VOICE_PROFILE_ID (worker)", "TELNYX_TEXML_APPLICATION_ID (worker)", "TELNYX_MESSAGING_PROFILE_ID (worker)"]);
    expect(worker.summary.missing["numbers:FR"]).toEqual(["TWILIO_SIP_TRUNK_SID (worker)"]);
    expect(worker.summary.missing["registration:FR"]).toBeUndefined();
    expect(worker.summary.missing.verify).toBeUndefined();
    expect(worker.summary.missing.numberTrials).toBeUndefined();
  });

  it("stays quiet on a deployment that sells no numbers", () => {
    const { summary, warning } = startupConfig("admin", { version: "development", env: {} });
    expect(summary.carriers).toEqual({ twilio: false, telnyx: false, zadarma: false });
    expect(summary.routing.numbers).toEqual({ "*": "twilio" });
    expect(summary.missing).toEqual({});
    expect(warning).toBeNull();
  });

  it("tells a worker with no routing settings what it lacks next to the admin", () => {
    // Production's worker in December 2026: Twilio only, no routing, no OpenAI project.
    const env = { DEPLOYMENT_MODE: "cloud", NODE_ENV: "production", TWILIO_ACCOUNT_SID: SECRETS.TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN: SECRETS.TWILIO_AUTH_TOKEN, TWILIO_SIP_TRUNK_SID: SECRETS.TWILIO_SIP_TRUNK_SID, TWILIO_ALERT_SMS_FROM: SECRETS.TWILIO_ALERT_SMS_FROM };
    const { summary, warning } = startupConfig("worker", { version: "v", env });
    expect(summary.routing.numbers).toEqual({ "*": "twilio" });
    expect(summary.unsetRouting).toEqual(["TELEPHONY_NUMBERS", "NUMBER_REGISTRATION_COUNTRIES"]);
    expect(summary.missing).toEqual({ staffFirst: ["OPENAI_PROJECT_ID (admin, worker)"] });
    expect(warning?.missing).toEqual({ staffFirst: ["OPENAI_PROJECT_ID (admin, worker)"] });
  });

  it("doesn't throw on odd values, and prints no unknown deployment mode", () => {
    const env = { DEPLOYMENT_MODE: "prod-Zq8Wx", TELEPHONY_NUMBERS: ",,*:,ES:TELNYX,", TELEPHONY_VERIFY: "  ", TELEPHONY_ALERT_SMS: "TELNYX", NUMBER_REGISTRATION_COUNTRIES: " es ,xx,", AI_EMBEDDING_TIMEOUT_MS: "soon", AI_EMBEDDING_BASE_URL: "not a url", STORAGE_PROVIDER: "gcs" };
    for (const service of ["admin", "worker"] as const) {
      const { summary } = startupConfig(service, { version: "v", env });
      expect(summary.deploymentMode).toBeNull();
      expect(JSON.stringify(summary)).not.toContain("Zq8Wx");
    }
  });

  it("names a routing setting that doesn't parse, without its value", () => {
    const { summary, warning } = startupConfig("admin", { version: "v", env: { TELEPHONY_NUMBERS: "ES=telnyx", TELEPHONY_LOOKUP: "telnyx" } });
    expect(summary.routing.numbers).toBeNull();
    expect(summary.routing.lookup).toBe("telnyx");
    expect(warning?.invalid).toEqual(["TELEPHONY_NUMBERS"]);
    expect(JSON.stringify(warning)).not.toContain("ES=telnyx");
  });
});

describe("logStartupConfig", () => {
  it("prints the line and sends it to PostHog Logs, with the warning when something is missing", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    logStartupConfig("worker", { TELEPHONY_NUMBERS: "ES:telnyx", SERVICE_VERSION: "deadbeef" });
    expect(JSON.parse(info.mock.calls[0]![0] as string)).toMatchObject({ event: "startup.config", service: "worker", version: "deadbeef" });
    expect(telemetry.emitInfoLog).toHaveBeenCalledWith("lobbystack-worker", "startup.config", expect.objectContaining({ service: "worker", carriers: JSON.stringify({ twilio: false, telnyx: false, zadarma: false }) }));
    expect(JSON.parse(warn.mock.calls[0]![0] as string)).toMatchObject({ event: "startup.config_warning", carriersUnconfigured: { "numbers:ES": "telnyx" } });
    expect(telemetry.emitWarnLog).toHaveBeenCalledWith("lobbystack-worker", "startup.config_warning", expect.objectContaining({ carriersUnconfigured: JSON.stringify({ "numbers:ES": "telnyx" }) }));
    info.mockRestore();
    warn.mockRestore();
  });

  it("names no attribute in a way PostHog Logs redacts", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    logStartupConfig("admin", { TELEPHONY_NUMBERS: "ES:telnyx", NUMBER_REGISTRATION_COUNTRIES: "ES", TELEPHONY_VERIFY: "telnyx" });
    logStartupConfig("worker", { TELEPHONY_NUMBERS: "ES:telnyx", NUMBER_REGISTRATION_COUNTRIES: "ES" });
    const calls = [...telemetry.emitInfoLog.mock.calls, ...telemetry.emitWarnLog.mock.calls];
    expect(telemetry.emitWarnLog).toHaveBeenCalledTimes(2);
    for (const [, , attributes] of calls) {
      for (const name of Object.keys(attributes as object)) {
        for (const part of POSTHOG_REDACTED_KEY_PARTS) expect(name.toLowerCase(), `${name} contains "${part}"`).not.toContain(part);
      }
    }
    info.mockRestore();
    warn.mockRestore();
  });

  it("reports a failure by the error's name only, without throwing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => { throw new TypeError(`bad ${SECRETS.TELNYX_API_KEY}`); });
    expect(() => logStartupConfig("admin", {})).not.toThrow();
    const printed = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(JSON.parse(printed)).toEqual({ event: "startup.config_failed", service: "admin", error: "TypeError" });
    expect(printed).not.toContain(SECRETS.TELNYX_API_KEY!.slice(0, 8));
    info.mockRestore();
    warn.mockRestore();
  });
});
