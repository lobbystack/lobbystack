import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ capture: vi.fn().mockResolvedValue(undefined) }));
vi.mock("posthog-node", () => ({ PostHog: class { captureExceptionImmediate = mocks.capture; } }));
import { reportPolarWebhookError, reportServerError } from "./error-reporting";

// Exercise the public-token fallback independently of the invoking shell's
// server telemetry configuration (release fixtures explicitly disable it).
// A deployed admin: a production build with a release, which sends exceptions.
beforeEach(() => {
  vi.stubEnv("POSTHOG_KEY", undefined);
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("SERVICE_VERSION", "3f96ae77f");
  vi.stubEnv("POSTHOG_CAPTURE_DEV_EXCEPTIONS", undefined);
});

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); mocks.capture.mockClear(); });
describe("server exception reporting", () => {
  it("keeps a local development server's exceptions out of PostHog error tracking, unless it opts in", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture");
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("SERVICE_VERSION", undefined);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await reportServerError(new Error("Local failure"), { operation: "fixture" });
    expect(logged).toHaveBeenCalled();
    expect(mocks.capture).not.toHaveBeenCalled();
    vi.stubEnv("POSTHOG_CAPTURE_DEV_EXCEPTIONS", "true");
    await reportServerError(new Error("Local failure the developer wants to see"), { operation: "fixture" });
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    expect(mocks.capture.mock.calls[0]![2]).toMatchObject({ service: "lobbystack-admin", environment: "development", release: "development" });
  });
  it("reports a Docker Compose self-host's exceptions, whose release reads development", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture");
    vi.stubEnv("SERVICE_VERSION", "development");
    vi.spyOn(console, "error").mockImplementation(() => {});
    await reportServerError(new Error("Self-hosted failure"), { operation: "fixture" });
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    expect(mocks.capture.mock.calls[0]![2]).toMatchObject({ service: "lobbystack-admin", release: "development" });
  });
  it("captures sanitized diagnostics once and retains correlation", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("Provider refused Bearer private-token for caller@example.com");
    await reportServerError(error, { operation: "fixture", errorId: "reference-123" });
    await reportServerError(error, { operation: "fixture" });
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    const [safe, , properties] = mocks.capture.mock.calls[0]!;
    expect(safe.message).not.toContain("private-token");
    expect(safe.stack).not.toContain("caller@example.com");
    expect(safe.stack).toContain("error-reporting.test.ts");
    expect(properties.errorId).toBe("reference-123");
  });
  it("keeps the database cause and drops Drizzle query parameters", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const cause = Object.assign(new Error("new row violates row-level security policy for table \"calendar_connections\""), { code: "42501", table: "calendar_connections", detail: "Failing row contains (secret-row-value)." });
    const error = new Error("Failed query: insert into \"calendar_connections\" values ($1, $2)\nparams: biz-1,encrypted-access-token", { cause });
    await reportServerError(error, { operation: "fixture" });
    const [safe, , properties] = mocks.capture.mock.calls[0]!;
    expect(safe.message).toContain("params: [omitted]");
    expect(safe.message).not.toContain("encrypted-access-token");
    expect(safe.stack).not.toContain("encrypted-access-token");
    expect(safe.stack).toContain("error-reporting.test.ts");
    expect(properties.cause).toEqual({ name: "Error", message: expect.stringContaining("row-level security"), code: "42501", table: "calendar_connections" });
    expect(JSON.stringify(logged.mock.calls)).not.toContain("secret-row-value");
    expect(JSON.stringify(logged.mock.calls)).toContain("42501");
  });
  it("drops every line of a multi-line Drizzle parameter from the stack", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await reportServerError(new Error("Failed query: insert into \"messages\" values ($1, $2)\nparams: biz-1,Hi Jane\nconfirming 12 Main St\ncard ending 4242"), { operation: "fixture" });
    const [safe] = mocks.capture.mock.calls[0]!;
    expect(safe.stack).toMatch(/^Error: Failed query: .*\nparams: \[omitted\]\n {4}at /);
    expect(safe.stack).toContain("error-reporting.test.ts");
    for (const text of [safe.stack, JSON.stringify(logged.mock.calls)]) {
      expect(text).not.toContain("12 Main St");
      expect(text).not.toContain("4242");
    }
  });
  it("masks values PostgreSQL quotes in the cause message", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const cause = Object.assign(new Error("invalid input syntax for type uuid: \"secret-business-value\""), { code: "22P02" });
    await reportServerError(new Error("Failed query: select 1\nparams: secret-business-value", { cause }), { operation: "fixture" });
    const [, , properties] = mocks.capture.mock.calls[0]!;
    expect(properties.cause).toEqual({ name: "Error", message: "invalid input syntax for type uuid: \"[value]\"", code: "22P02" });
  });
  it("sends a Polar webhook report with Polar's ids and the reason, and types out any other field", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture");
    vi.stubEnv("APP_BASE_URL", "https://staging.lobbystack.com");
    vi.spyOn(console, "error").mockImplementation(() => {});
    await reportPolarWebhookError(new Error("fixture"), { operation: "polar_webhook.unresolved", route: "/api/webhooks/polar", method: "POST", provider: "polar", eventType: "subscription.active", reason: "unknown_business", providerEventId: "delivery-1", subscriptionId: "sub-1" });
    const [, , properties] = mocks.capture.mock.calls[0]!;
    expect(properties).toMatchObject({ operation: "polar_webhook.unresolved", reason: "unknown_business", providerEventId: "delivery-1", subscriptionId: "sub-1", environment: "staging", alertable: true });
    // Compile-time only: typecheck fails if a customer field fits either context. Never called.
    const typeChecks = () => [
      // @ts-expect-error a Polar report has no email field
      reportPolarWebhookError(new Error("fixture"), { operation: "polar_webhook.failed", route: "/api/webhooks/polar", method: "POST", provider: "polar", email: "caller@example.test" }),
      // @ts-expect-error a Polar report takes only its own reason codes
      reportPolarWebhookError(new Error("fixture"), { operation: "polar_webhook.unresolved", route: "/api/webhooks/polar", method: "POST", provider: "polar", reason: "Jane Doe" }),
      // @ts-expect-error other reports take no extra fields
      reportServerError(new Error("fixture"), { operation: "fixture", reason: "unknown_business" }),
    ];
    void typeChecks;
  });
  it("does not replace application failures when delivery fails", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.capture.mockRejectedValueOnce(new Error("offline"));
    await expect(reportServerError(new Error("fixture"), { operation: "fixture" })).resolves.toBeUndefined();
  });
});
