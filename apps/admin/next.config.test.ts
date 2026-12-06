import { readFileSync } from "node:fs";
import type { NextConfig } from "next";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_REGISTRATION_DOCUMENTS, MAX_REGISTRATION_FILE_BYTES, type RegistrationRequirements } from "@lobbystack/providers/telephony/numberRegistration";

import { maxSubmissionBytes } from "./src/lib/number-registrations";

// The matcher Next itself uses for redirects, which ships without types.
const { compile, match } = createRequire(import.meta.url)("next/dist/compiled/path-to-regexp") as {
  match: (pattern: string) => (path: string) => false | { params: Record<string, string> };
  compile: (pattern: string) => (params: Record<string, string>) => string;
};

const withPostHogConfig = vi.hoisted(() => vi.fn((config: NextConfig, options: unknown) => ({ config, options })));
vi.mock("@posthog/nextjs-config", () => ({ withPostHogConfig }));
vi.mock("server-only", () => ({}));

// What Railway hands a GitHub deploy's Docker build: the commit SHA as a build
// arg, next to a SERVICE_VERSION variable that stayed pinned to an old commit.
const RAILWAY_BUILD = {
  RAILWAY_GIT_COMMIT_SHA: "f7d94058ca01a771f293f9447b9e68f1a939b234",
  SERVICE_VERSION: "faac87ba",
  DEPLOYMENT_MODE: "",
  POSTHOG_SOURCEMAP_API_KEY: "phx_fixture",
};

async function loadConfig(env: Record<string, string>) {
  for (const name of ["RAILWAY_GIT_COMMIT_SHA", "RAILWAY_DEPLOYMENT_ID", "SERVICE_VERSION", "DEPLOYMENT_MODE", "POSTHOG_SOURCEMAP_API_KEY"]) vi.stubEnv(name, "");
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.resetModules();
  return (await import("./next.config")).default as unknown;
}

afterEach(() => {
  vi.unstubAllEnvs();
  withPostHogConfig.mockClear();
});

describe("admin build release", () => {
  it("uses the deployed commit for the bundle, the deployment ID, and the source map upload", async () => {
    const { config, options } = await loadConfig(RAILWAY_BUILD) as { config: NextConfig; options: { sourcemaps: { releaseVersion: string } } };
    expect(config.env?.NEXT_PUBLIC_SERVICE_VERSION).toBe(RAILWAY_BUILD.RAILWAY_GIT_COMMIT_SHA);
    expect(config.deploymentId).toBe(RAILWAY_BUILD.RAILWAY_GIT_COMMIT_SHA);
    expect(options.sourcemaps.releaseVersion).toBe(RAILWAY_BUILD.RAILWAY_GIT_COMMIT_SHA);
  });

  it("leaves the deployment ID unset for a local build without a release", async () => {
    const config = await loadConfig({}) as NextConfig;
    expect(withPostHogConfig).not.toHaveBeenCalled();
    expect(config.env?.NEXT_PUBLIC_SERVICE_VERSION).toBe("development");
    expect(config.deploymentId).toBeUndefined();
  });

  it("does not bake a deployment mode into the browser bundle", async () => {
    const { config } = await loadConfig({ ...RAILWAY_BUILD, DEPLOYMENT_MODE: "cloud" }) as { config: NextConfig };
    expect(config.env).not.toHaveProperty("NEXT_PUBLIC_DEPLOYMENT_MODE");
  });

  it("passes Railway's commit SHA into the Docker build that runs next build", () => {
    const buildStage = dockerBuildStage();
    const commitArg = buildStage.indexOf("ARG RAILWAY_GIT_COMMIT_SHA\n");
    expect(commitArg).toBeGreaterThan(-1);
    expect(commitArg).toBeLessThan(buildStage.indexOf("RUN pnpm --filter @lobbystack/admin... build"));
  });
});

const BRAND_LINK_VARIABLES = ["NEXT_PUBLIC_LANDING_SITE_URL", "NEXT_PUBLIC_TERMS_URL", "NEXT_PUBLIC_PRIVACY_URL", "NEXT_PUBLIC_DOCS_SITE_URL", "NEXT_PUBLIC_CONTACT_EMAIL"];

describe("admin build links", () => {
  it("writes the deployment's links into the build", async () => {
    const config = await loadConfig({
      NEXT_PUBLIC_LANDING_SITE_URL: "https://acme.example",
      NEXT_PUBLIC_TERMS_URL: "https://acme.example/legal/terms",
      NEXT_PUBLIC_PRIVACY_URL: "https://acme.example/legal/privacy",
      NEXT_PUBLIC_DOCS_SITE_URL: "https://acme.example",
      NEXT_PUBLIC_CONTACT_EMAIL: "support@acme.example",
    }) as NextConfig;
    expect(config.env).toMatchObject({
      NEXT_PUBLIC_LANDING_SITE_URL: "https://acme.example",
      NEXT_PUBLIC_TERMS_URL: "https://acme.example/legal/terms",
      NEXT_PUBLIC_PRIVACY_URL: "https://acme.example/legal/privacy",
      NEXT_PUBLIC_DOCS_SITE_URL: "https://acme.example",
      NEXT_PUBLIC_CONTACT_EMAIL: "support@acme.example",
    });
  });

  it("fixes unset links as empty, so a value added at run time can't split the server from the browser", async () => {
    for (const name of BRAND_LINK_VARIABLES) vi.stubEnv(name, undefined);
    const config = await loadConfig({}) as NextConfig;
    for (const name of BRAND_LINK_VARIABLES) expect(config.env?.[name]).toBe("");
  });

  it("passes the deployment's links to the Docker build that runs next build, with LobbyStack's as the default", () => {
    const buildStage = dockerBuildStage();
    const adminBuild = buildStage.indexOf("RUN pnpm --filter @lobbystack/admin... build");
    for (const name of BRAND_LINK_VARIABLES) {
      // No default value, so an image built without one links to LobbyStack's pages.
      const linkArg = buildStage.indexOf(`ARG ${name}\n`);
      expect(linkArg, name).toBeGreaterThan(-1);
      expect(linkArg, name).toBeLessThan(adminBuild);
    }
  });
});

function dockerBuildStage() {
  // A Windows checkout with core.autocrlf has CRLF line endings.
  const dockerfile = readFileSync(new URL("../../Dockerfile.admin", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  return dockerfile.slice(0, dockerfile.indexOf(" AS runtime"));
}

describe("development hosts", () => {
  it("lets partners' subdomains load development resources once partnerFeatures accepts the base domain", async () => {
    for (const name of ["ALLOWED_DEV_ORIGINS", "MARKETING_HOSTS"]) vi.stubEnv(name, "");
    expect((await loadConfig({ PARTNER_BASE_DOMAIN: " Partners.Localhost. " }) as NextConfig).allowedDevOrigins).toEqual(["*.partners.localhost"]);
    // A value partnerFeatures ignores adds nothing.
    for (const value of ["", "https://partners.localhost", "*.partners.localhost"]) {
      expect((await loadConfig({ PARTNER_BASE_DOMAIN: value }) as NextConfig).allowedDevOrigins, value).toEqual([]);
    }
  });
});

describe("moved routes", () => {
  // Where a request for `path` lands, matching the redirects in order as Next does, or null when none matches.
  async function landing(path: string): Promise<{ destination: string; permanent: boolean } | null> {
    const redirects = (await (await loadConfig({}) as NextConfig).redirects?.()) ?? [];
    for (const redirect of redirects) {
      const found = match(redirect.source)(path);
      if (!found) continue;
      // Next fills parameters in the destination's query too.
      const [pathname, query] = redirect.destination.split("?") as [string, string | undefined];
      const params = found.params as Record<string, string>;
      const destination = compile(pathname)(params) + (query ? `?${query.replace(/:(\w+)/g, (_, name: string) => params[name] ?? "")}` : "");
      return { destination, permanent: Boolean(redirect.permanent) };
    }
    return null;
  }

  it.each([
    ["/calls", "/inbox?channel=phone_call"],
    ["/calls/call-1", "/inbox?call=call-1"],
    ["/messages", "/inbox"],
    ["/agent", "/agents/primary"],
    ["/agent/basic-settings", "/agents/primary"],
    ["/agent/rules", "/agents/primary/rules"],
    ["/agents/agent-1/instructions", "/agents/agent-1/rules"],
    ["/agents/primary/instructions", "/agents/primary/rules"],
    ["/agent/integrations", "/agents/primary/channels"],
    ["/agent/knowledge", "/business/knowledge"],
    ["/agent/services", "/business/services"],
    ["/agent/employees", "/business/employees"],
    ["/integrations", "/business/integrations"],
    ["/integrations/webhooks", "/workspace/webhooks"],
    ["/widget", "/agents/primary/channels/widget"],
    ["/settings/widget", "/agents/primary/channels/widget"],
    ["/settings/phone-number", "/agents/primary/channels/phone"],
    ["/settings/account", "/account"],
    ["/settings/appearance", "/account/appearance"],
    ["/settings/notifications", "/account/notifications"],
    ["/settings/plan", "/workspace/billing"],
    ["/settings/team", "/workspace/team"],
    ["/settings/usage", "/workspace/usage"],
    ["/settings/subscription", "/workspace/subscription"],
    ["/settings/partner-access", "/workspace/partner-access"],
    ["/settings/api-keys", "/workspace/api-keys"],
    ["/settings/connected-apps", "/workspace/api-keys"],
  ])("sends %s to %s for now, since emails keep linking the old path", async (path, destination) => {
    expect(await landing(path)).toEqual({ destination, permanent: false });
  });

  it("leaves Settings itself and the new pages alone", async () => {
    for (const path of ["/settings", "/workspace", "/agents/primary", "/account", "/inbox", "/calls/call-1/extra", "/agent/unknown", "/settings/unknown"]) expect(await landing(path), path).toBeNull();
  });

  it("sends the partner console's old Stripe page to Payments", async () => {
    expect(await landing("/partner/partner-1/stripe")).toEqual({ destination: "/partner/partner-1/payments", permanent: true });
  });
});

describe("request bodies through the proxy", () => {
  function registrationRequirements(documents: number): RegistrationRequirements {
    return {
      carrier: "twilio",
      countryCode: "FR",
      kind: "local",
      fields: [{ key: "business_registration_number", label: "Registration number", input: "text" }],
      documents: Array.from({ length: documents }, (_, index) => ({ key: `document_${index}`, label: `Document ${index}`, types: [{ type: "commercial_registrar_excerpt", label: "Excerpt" }] })),
      address: true,
      fileTypes: ["application/pdf"],
    };
  }

  it("buffers the largest number registration the route accepts, so it reaches the route whole", async () => {
    const limit = (await loadConfig({}) as NextConfig).experimental?.proxyClientMaxBodySize;
    expect(typeof limit).toBe("number");
    for (let documents = 0; documents <= 12; documents += 1) {
      expect(limit as number, `${documents} documents`).toBeGreaterThanOrEqual(maxSubmissionBytes(registrationRequirements(documents)));
    }
    // A real multipart body with every document at its limit fits too.
    const form = new FormData();
    form.set("businessName", "x".repeat(200));
    form.set("fields", JSON.stringify({ business_registration_number: "x".repeat(200) }));
    form.set("address", JSON.stringify({ street: "x".repeat(200), city: "x".repeat(200), postalCode: "75001" }));
    for (let index = 0; index < MAX_REGISTRATION_DOCUMENTS; index += 1) {
      form.set(`document:document_${index}`, new File([new Uint8Array(MAX_REGISTRATION_FILE_BYTES)], `document-${index}.pdf`, { type: "application/pdf" }));
      form.set(`documentType:document_${index}`, "commercial_registrar_excerpt");
    }
    const body = await new Response(form).arrayBuffer();
    expect(body.byteLength).toBeLessThanOrEqual(maxSubmissionBytes(registrationRequirements(MAX_REGISTRATION_DOCUMENTS)));
    expect(body.byteLength).toBeLessThanOrEqual(limit as number);
  });
});
