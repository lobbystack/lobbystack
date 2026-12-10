import { createEmbeddingProvider } from "@lobbystack/providers/ai/embeddingProvider";
import { createKnowledgeReranker } from "@lobbystack/providers/ai/knowledgeReranker";
import { configuredStorageProvider } from "@lobbystack/providers/storage/provider";
import { carrierConfigured, countryRegistration, numberCarriersConfigured, telephonyRoutes, type TelephonyRoutes } from "@lobbystack/providers/telephony/config";
import { CARRIER_IDS, type CarrierId } from "@lobbystack/providers/telephony/types";
import { parseDeploymentMode, partnerFeatures } from "@lobbystack/shared";
import { emitInfoLog, emitWarnLog, telemetryRelease } from "@lobbystack/telemetry/node";

import { listedNumberRegistrationCountries } from "./numberRegistrationCountries";
import { numberTrialMarkSecretWarning } from "./numberTrialMarks";

// The line the admin and the worker each log when they start, so anyone with
// the logs can see which settings a deployment has without reading its
// environment. It holds setting names, carrier names, country codes and
// booleans, never a setting's value. See "Check a service's settings" in
// docs/deployment/dokploy.md.

type Env = Record<string, string | undefined>;
export type StartupService = "admin" | "worker";

/** A setting and the apps that read it, as docs/voice/runtime.md lists them. */
type Setting = { name: string; apps: readonly StartupService[] };

const BOTH: readonly StartupService[] = ["admin", "worker"];
const ADMIN: readonly StartupService[] = ["admin"];
const WORKER: readonly StartupService[] = ["worker"];

const CREDENTIALS: Record<CarrierId, Setting[]> = {
  twilio: [{ name: "TWILIO_ACCOUNT_SID", apps: BOTH }, { name: "TWILIO_AUTH_TOKEN", apps: BOTH }],
  telnyx: [{ name: "TELNYX_API_KEY", apps: BOTH }],
  zadarma: [{ name: "ZADARMA_API_KEY", apps: BOTH }, { name: "ZADARMA_API_SECRET", apps: BOTH }],
};

/** What a number bought from the carrier needs to take calls and texts. */
const NUMBER_SETTINGS: Record<CarrierId, Setting[]> = {
  twilio: [{ name: "TWILIO_SIP_TRUNK_SID", apps: WORKER }],
  telnyx: [
    { name: "OPENAI_PROJECT_ID", apps: BOTH },
    { name: "TELNYX_OUTBOUND_VOICE_PROFILE_ID", apps: WORKER },
    { name: "TELNYX_TEXML_APPLICATION_ID", apps: WORKER },
    { name: "TELNYX_MESSAGING_PROFILE_ID", apps: WORKER },
    { name: "TELNYX_PUBLIC_KEY", apps: ADMIN },
    { name: "TELNYX_TEXML_WEBHOOK_SECRET", apps: ADMIN },
  ],
  zadarma: [{ name: "ZADARMA_DOCUMENTS_GROUP_ID", apps: BOTH }, { name: "ZADARMA_SIP_HOST", apps: BOTH }],
};

/** What a business's own registration with the carrier needs, on top of the number's settings. */
const REGISTRATION_SETTINGS: Record<CarrierId, Setting[]> = {
  twilio: [{ name: "TWILIO_REGULATORY_EMAIL", apps: ADMIN }],
  telnyx: [],
  zadarma: [],
};

const VERIFY_SETTINGS: Record<CarrierId, Setting[]> = {
  twilio: [{ name: "TWILIO_VERIFY_SERVICE_SID", apps: ADMIN }],
  telnyx: [{ name: "TELNYX_VERIFY_PROFILE_ID", apps: ADMIN }],
  zadarma: [],
};

/** The routing settings and the apps that read them. */
const ROUTING_SETTINGS = {
  numbers: { name: "TELEPHONY_NUMBERS", apps: BOTH },
  verify: { name: "TELEPHONY_VERIFY", apps: ADMIN },
  lookup: { name: "TELEPHONY_LOOKUP", apps: ADMIN },
  alertSms: { name: "TELEPHONY_ALERT_SMS", apps: BOTH },
} as const;

/** The routing settings docs/voice/runtime.md puts on both apps. Listed when unset, so the two lines show when the apps disagree. */
const SHARED_ROUTING_SETTINGS = ["TELEPHONY_NUMBERS", "NUMBER_REGISTRATION_COUNTRIES"] as const;

/** A Twilio number rings a staff phone first through the admin's webhooks, which dial GPT-Live at the project's SIP address. */
const STAFF_FIRST_SETTINGS: Setting[] = [{ name: "OPENAI_PROJECT_ID", apps: BOTH }];

export type StartupFeatures = { email: boolean; embeddings: boolean; rerank: string | false; firecrawl: boolean; polar: boolean; stripeConnect: boolean; turnstile: boolean; objectStorage: boolean };

/** The apps that read each optional feature's settings. An app reports only its own, so a feature it never uses doesn't show as off. */
const FEATURE_APPS: Record<keyof StartupFeatures, readonly StartupService[]> = {
  email: WORKER,
  embeddings: BOTH,
  rerank: BOTH,
  firecrawl: WORKER,
  polar: BOTH,
  stripeConnect: BOTH,
  turnstile: ADMIN,
  objectStorage: BOTH,
};

function startupFeatures(service: StartupService, env: Env): Partial<StartupFeatures> {
  const read: { [K in keyof StartupFeatures]: () => StartupFeatures[K] } = {
    email: () => isSet(env, "SMTP_HOST"),
    embeddings: () => createEmbeddingProvider(env) !== undefined,
    rerank: () => createKnowledgeReranker(env)?.name ?? false,
    firecrawl: () => isSet(env, "FIRECRAWL_API_KEY"),
    polar: () => isSet(env, "POLAR_ACCESS_TOKEN") && isSet(env, "POLAR_ORGANIZATION_ID"),
    stripeConnect: () => partnerFeatures(env).stripeConnect,
    turnstile: () => isSet(env, "TURNSTILE_SECRET_KEY"),
    objectStorage: () => configuredStorageProvider(env) === "s3",
  };
  const features: Partial<Record<keyof StartupFeatures, StartupFeatures[keyof StartupFeatures]>> = {};
  for (const name of Object.keys(FEATURE_APPS) as (keyof StartupFeatures)[]) {
    if (FEATURE_APPS[name].includes(service)) features[name] = read[name]();
  }
  return features as Partial<StartupFeatures>;
}

export type StartupConfigSummary = {
  event: "startup.config";
  service: StartupService;
  version: string;
  deploymentMode: string | null;
  /** Which carriers have API credentials. */
  carriers: Record<CarrierId, boolean>;
  /** The parsed routing, by country for numbers with `*` for the rest. Null for a setting that doesn't parse. */
  routing: { numbers: Record<string, CarrierId> | null; verify: CarrierId | null; lookup: CarrierId | null; alertSms: CarrierId | null };
  registrationCountries: string[];
  /** TELEPHONY_NUMBERS and NUMBER_REGISTRATION_COUNTRIES when unset here. Both apps need the same values. */
  unsetRouting: string[];
  /** For each capability this app serves, such as `numbers:ES`, the settings it needs that aren't set, as `NAME (apps)`. */
  missing: Record<string, string[]>;
  /** The optional features this app reads. `rerank` names the reranker written conversations use, such as `responses:gpt-5.4-nano`, or is false. */
  features: Partial<StartupFeatures>;
};

export type StartupConfigWarning = {
  event: "startup.config_warning";
  service: StartupService;
  /**
   * Capabilities routed to a carrier that has no credentials, such as
   * `{ "numbers:ES": "telnyx" }`. PostHog Logs replaces the value of any
   * attribute whose name contains a sensitive word, such as "credential", so
   * no attribute here may use one: https://posthog.com/docs/logs/pii-scrubbing
   */
  carriersUnconfigured: Record<string, CarrierId>;
  missing: Record<string, string[]>;
  /** Routing settings that don't parse. */
  invalid: string[];
};

function isSet(env: Env, name: string): boolean {
  return Boolean(env[name]?.trim());
}

function label(setting: Setting): string {
  return `${setting.name} (${setting.apps.join(", ")})`;
}

/** Each routing setting parsed on its own, so one typo doesn't hide the others. */
function parsedRouting(env: Env): { routes: Partial<TelephonyRoutes>; invalid: string[] } {
  const routes: Partial<TelephonyRoutes> = {};
  const invalid: string[] = [];
  for (const key of Object.keys(ROUTING_SETTINGS) as (keyof typeof ROUTING_SETTINGS)[]) {
    const name = ROUTING_SETTINGS[key].name;
    try {
      const parsed = telephonyRoutes({ [name]: env[name] });
      (routes as Record<string, unknown>)[key] = parsed[key];
    } catch {
      invalid.push(name);
    }
  }
  return { routes, invalid };
}

/**
 * The startup line and, when something is missing, the warning line. Only
 * settings this app reads count: the admin can't see the worker's
 * environment, so each reports its own.
 */
export function startupConfig(service: StartupService, input: { version: string; env?: Env }): { summary: StartupConfigSummary; warning: StartupConfigWarning | null } {
  const env = input.env ?? process.env;
  const carriers = Object.fromEntries(CARRIER_IDS.map((carrier) => [carrier, carrierConfigured(carrier, env)])) as Record<CarrierId, boolean>;
  const { routes, invalid } = parsedRouting(env);
  const registrationCountries = listedNumberRegistrationCountries(env);
  const missing: Record<string, string[]> = {};
  const carriersUnconfigured: Record<string, CarrierId> = {};

  // A capability counts when its setting names the carrier, or when it falls
  // back to a carrier that has credentials. A deployment that sells no
  // numbers doesn't warn about Twilio.
  const check = (key: string, carrier: CarrierId, explicit: boolean, apps: readonly StartupService[], settings: Setting[]) => {
    if (!apps.includes(service) || (!explicit && !carriers[carrier])) return;
    if (!carriers[carrier]) carriersUnconfigured[key] = carrier;
    const names = [...CREDENTIALS[carrier], ...settings].filter((setting) => setting.apps.includes(service) && !isSet(env, setting.name)).map(label);
    if (names.length) missing[key] = [...new Set(names)];
  };

  if (routes.numbers) {
    const { byCountry, fallback } = routes.numbers;
    const countries = [...new Set([...Object.keys(byCountry), ...registrationCountries])].sort();
    for (const country of countries) {
      const carrier = byCountry[country] ?? fallback;
      const registration = (countryRegistration(carrier, country, env)?.missing ?? []).map((name) => ({ name, apps: BOTH }));
      check(`numbers:${country}`, carrier, true, BOTH, [...NUMBER_SETTINGS[carrier], ...registration]);
    }
    const explicitFallback = /(^|,)\s*\*\s*:/.test(env.TELEPHONY_NUMBERS ?? "");
    check("numbers:*", fallback, explicitFallback, BOTH, NUMBER_SETTINGS[fallback]);
    for (const country of registrationCountries) {
      const carrier = byCountry[country] ?? fallback;
      check(`registration:${country}`, carrier, true, BOTH, REGISTRATION_SETTINGS[carrier]);
    }
  }
  if (routes.verify) check("verify", routes.verify, isSet(env, "TELEPHONY_VERIFY"), ADMIN, VERIFY_SETTINGS[routes.verify]);
  if (routes.lookup) check("lookup", routes.lookup, isSet(env, "TELEPHONY_LOOKUP"), ADMIN, []);
  if (routes.alertSms) {
    // The sender's number falls back to TWILIO_ALERT_SMS_FROM, as alertSmsFrom reads it.
    const from = isSet(env, "TELEPHONY_ALERT_SMS_FROM") || isSet(env, "TWILIO_ALERT_SMS_FROM") ? [] : [{ name: "TELEPHONY_ALERT_SMS_FROM", apps: BOTH }];
    check("alertSms", routes.alertSms, isSet(env, "TELEPHONY_ALERT_SMS"), BOTH, from);
  }
  // Any Twilio number can ring staff first. Without the project, the admin
  // refuses the setting and the worker won't route a number to the webhooks.
  check("staffFirst", "twilio", false, BOTH, STAFF_FIRST_SETTINGS);
  if (service === "admin" && invalid.length === 0 && numberTrialMarkSecretWarning(env, numberCarriersConfigured(env))) {
    missing.numberTrials = [label({ name: "NUMBER_TRIAL_MARK_SECRET", apps: ADMIN })];
  }

  const ownInvalid = invalid.filter((name) => Object.values(ROUTING_SETTINGS).some((setting) => setting.name === name && setting.apps.includes(service)));
  const summary: StartupConfigSummary = {
    event: "startup.config",
    service,
    version: input.version,
    deploymentMode: parseDeploymentMode(env.DEPLOYMENT_MODE) ?? null,
    carriers,
    routing: {
      numbers: routes.numbers ? { ...routes.numbers.byCountry, "*": routes.numbers.fallback } : null,
      verify: routes.verify ?? null,
      lookup: routes.lookup ?? null,
      alertSms: routes.alertSms ?? null,
    },
    registrationCountries,
    unsetRouting: SHARED_ROUTING_SETTINGS.filter((name) => !isSet(env, name)),
    missing,
    features: startupFeatures(service, env),
  };
  const warn = Object.keys(missing).length > 0 || Object.keys(carriersUnconfigured).length > 0 || ownInvalid.length > 0;
  return { summary, warning: warn ? { event: "startup.config_warning", service, carriersUnconfigured, missing, invalid: ownInvalid } : null };
}

/** The same record as flat OTel log attributes, with nested parts as JSON. */
export function startupConfigAttributes(record: StartupConfigSummary | StartupConfigWarning): Record<string, string | number | boolean> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : JSON.stringify(value)]));
}

/**
 * Logs the startup line to stdout and to PostHog Logs, and the warning line
 * when something is missing. Call it after initializeTelemetry, so the OTel
 * records have an exporter.
 */
export function logStartupConfig(service: StartupService, env: Env = process.env): void {
  const loggerName = `lobbystack-${service}`;
  try {
    const { summary, warning } = startupConfig(service, { version: telemetryRelease(env), env });
    console.info(JSON.stringify(summary));
    emitInfoLog(loggerName, summary.event, startupConfigAttributes(summary));
    if (!warning) return;
    console.warn(JSON.stringify(warning));
    emitWarnLog(loggerName, warning.event, startupConfigAttributes(warning));
  } catch (error) {
    // The line is a report and never stops a start. An error's message can
    // quote a setting's value, so only its name goes out.
    const failure = { event: "startup.config_failed", service, error: error instanceof Error ? error.name : typeof error };
    try {
      console.warn(JSON.stringify(failure));
      emitWarnLog(loggerName, failure.event, failure);
    } catch {
      // Nothing left to report to.
    }
  }
}
