import { expect, it } from "vitest";

import { EMBED_PATH_PREFIXES, embeddableSecurityHeaders, isEmbeddablePath, marketingSecurityHeaders, securityHeaders, toNextHeaderList } from "./security-headers";

const env = { NODE_ENV: "production" } as Record<string, string | undefined>;

it("denies framing for regular app routes", () => {
  const headers = securityHeaders(env);
  expect(headers["X-Frame-Options"]).toBe("DENY");
  expect(headers["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
  expect(headers["X-Content-Type-Options"]).toBe("nosniff");
});

it("keeps embeddable routes frameable without conflicting framing headers", () => {
  const headers = embeddableSecurityHeaders(env);
  expect(headers).not.toHaveProperty("X-Frame-Options");
  expect(headers["Content-Security-Policy"]).toContain("frame-ancestors *");
  expect(headers["Content-Security-Policy"]).not.toContain("frame-ancestors 'none'");
  expect(headers["X-Content-Type-Options"]).toBe("nosniff");
});

it("classifies only the embed surfaces as embeddable", () => {
  for (const prefix of EMBED_PATH_PREFIXES) {
    expect(isEmbeddablePath(prefix)).toBe(true);
  }
  expect(isEmbeddablePath("/embed/abc123")).toBe(true);
  expect(isEmbeddablePath("/embedding")).toBe(false);
  expect(isEmbeddablePath("/embed")).toBe(false);
  expect(isEmbeddablePath("/login")).toBe(false);
});

it("converts header records into the next.config header list shape", () => {
  expect(toNextHeaderList({ "X-Frame-Options": "DENY" })).toEqual([{ key: "X-Frame-Options", value: "DENY" }]);
});

function scriptSrc(csp: string | undefined): string[] {
  const directive = (csp ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith("script-src "));
  return directive ? directive.split(" ").slice(1) : [];
}

it("lets the marketing site run Pagefind's WebAssembly without allowing eval in production", () => {
  const sources = scriptSrc(marketingSecurityHeaders(env)["Content-Security-Policy"]);
  expect(sources).toContain("'wasm-unsafe-eval'");
  expect(sources).not.toContain("'unsafe-eval'");
});

it("keeps WebAssembly and eval off the dashboard's policy in production", () => {
  const sources = scriptSrc(securityHeaders(env)["Content-Security-Policy"]);
  expect(sources).not.toContain("'wasm-unsafe-eval'");
  expect(sources).not.toContain("'unsafe-eval'");
});

function directive(csp: string | undefined, name: string): string[] {
  const found = (csp ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name} `));
  return found ? found.split(" ").slice(1) : [];
}

it("lets the marketing site load the chat widget from the dashboard host, and keeps it off the dashboard's policy", () => {
  const marketing = marketingSecurityHeaders({ ...env, APP_BASE_URL: "https://app.example.test" });
  for (const name of ["script-src", "frame-src", "connect-src"]) {
    expect(directive(marketing["Content-Security-Policy"], name)).toContain("https://app.lobbystack.com");
  }
  expect(marketing["Permissions-Policy"]).toContain('microphone=(self "https://app.lobbystack.com")');
  const dashboard = securityHeaders(env);
  expect(directive(dashboard["Content-Security-Policy"], "script-src")).not.toContain("https://app.lobbystack.com");
  expect(dashboard["Permissions-Policy"]).toContain("microphone=(self)");
});
