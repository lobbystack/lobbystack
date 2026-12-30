import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";

import { exceptionCaptureEnabled, forceFlushTelemetryLogs, getLogger, injectTraceContext, telemetryRelease, traceSampleRatio, initializeTelemetry, isStorageHttpRequest, redactExportAttributes, redactExportLogValue, redactOtelExceptionText, registerStorageHttpEndpoint, shutdownTelemetry, withExtractedTraceContext, withSpan } from "./node";

afterEach(async () => {
  vi.unstubAllEnvs();
  await shutdownTelemetry();
});

describe("trace sampling", () => {
  it("keeps a tenth of traces unless the deployment names a ratio", () => {
    expect(traceSampleRatio({})).toBe(0.1);
    expect(traceSampleRatio({ OTEL_TRACES_SAMPLER_ARG: "0.05" })).toBe(0.05);
    for (const value of ["2", "-1", "all"]) expect(traceSampleRatio({ OTEL_TRACES_SAMPLER_ARG: value })).toBe(0.1);
  });
});

describe("exception capture", () => {
  it("sends exceptions from a production runtime and keeps a local runtime's out, unless it opts in", () => {
    expect(exceptionCaptureEnabled({ NODE_ENV: "production", SERVICE_VERSION: "3f96ae77f" })).toBe(true);
    expect(exceptionCaptureEnabled({ NODE_ENV: "production", RAILWAY_GIT_COMMIT_SHA: "3f96ae77f", SERVICE_VERSION: "development" })).toBe(true);
    // A Docker Compose self-host builds with SERVICE_VERSION=development from .env.example and runs with NODE_ENV=production.
    expect(exceptionCaptureEnabled({ NODE_ENV: "production", SERVICE_VERSION: "development" })).toBe(true);
    expect(exceptionCaptureEnabled({ NODE_ENV: "production" })).toBe(true);
    // `next dev` sets NODE_ENV to development; the worker's `tsx watch` leaves it unset.
    expect(exceptionCaptureEnabled({ NODE_ENV: "development", SERVICE_VERSION: "development" })).toBe(false);
    expect(exceptionCaptureEnabled({ NODE_ENV: "development", SERVICE_VERSION: "3f96ae77f" })).toBe(false);
    expect(exceptionCaptureEnabled({ SERVICE_VERSION: "development" })).toBe(false);
    expect(exceptionCaptureEnabled({})).toBe(false);
    expect(exceptionCaptureEnabled({ NODE_ENV: "development", POSTHOG_CAPTURE_DEV_EXCEPTIONS: "true" })).toBe(true);
    expect(exceptionCaptureEnabled({ NODE_ENV: "development", POSTHOG_CAPTURE_DEV_EXCEPTIONS: "1" })).toBe(false);
  });

  it("names the release from Railway's commit, then SERVICE_VERSION", () => {
    expect(telemetryRelease({ RAILWAY_GIT_COMMIT_SHA: "abc", SERVICE_VERSION: "def" })).toBe("abc");
    expect(telemetryRelease({ SERVICE_VERSION: "def" })).toBe("def");
    expect(telemetryRelease({ SERVICE_VERSION: "" })).toBe("development");
  });
});

describe("OTel exception redaction", () => {
  it("removes credentials and customer identifiers from exception text", () => {
    const value = redactOtelExceptionText("caller +14165551234 email person@example.com Bearer secret-token sk-live_123 eyJabc.def.ghi");
    expect(value).not.toContain("+14165551234");
    expect(value).not.toContain("person@example.com");
    expect(value).not.toContain("secret-token");
    expect(value).not.toContain("sk-live_123");
    expect(value).not.toContain("eyJabc.def.ghi");
  });

  it("drops the bound parameters Drizzle appends to query errors", () => {
    const value = redactOtelExceptionText("Failed query: insert into \"calendar_connections\" values ($1, $2)\nparams: biz-1,encrypted-access-token\n    at queryWithCache (chunk.js:8:1)");
    expect(value).toBe("Failed query: insert into \"calendar_connections\" values ($1, $2)\nparams: [omitted]\n    at queryWithCache (chunk.js:8:1)");
    expect(redactOtelExceptionText("params: biz-1,encrypted-access-token")).toBe("params: [omitted]");
  });

  it("drops a multi-line parameter whose line starts with 'at'", () => {
    expect(redactOtelExceptionText("Failed query: x\nparams: biz-1,Hi Jane,\n\nat 3pm we confirm 12 Main St")).toBe("Failed query: x\nparams: [omitted]");
    expect(redactOtelExceptionText("Failed query: x\nparams: Hi\n at 12 Main St\n    at query (chunk.js:8:1)")).toBe("Failed query: x\nparams: [omitted]\n    at query (chunk.js:8:1)");
  });

  it("removes signed storage URLs from exception text", () => {
    const value = redactOtelExceptionText("Upload failed at https://storage.example.test/business/private.pdf?X-Amz-Credential=credential-marker&X-Amz-Signature=signature-marker");
    expect(value).toBe("Upload failed at [redacted-signed-url]");
  });

  it("redacts Collector-era attributes before direct export", () => {
    expect(redactExportAttributes({
      "db.statement": "select * from contacts where email = 'person@example.com'",
      "http.request.body": "private body",
      "url.full": "https://example.test/private?token=secret",
      "customer.email": "person@example.com",
      "storage.object_key": "business/private.pdf",
      "http.response.status_code": 200,
    })).toEqual({
      "db.statement": "[redacted]",
      "http.request.body": "[redacted]",
      "url.full": "[redacted]",
      "customer.email": "[redacted]",
      "storage.object_key": "[redacted]",
      "http.response.status_code": 200,
    });
  });

  it("redacts nested structured log bodies before direct export", () => {
    expect(redactExportLogValue({
      event: "upload_failed",
      request: {
        body: "private body",
        customerEmail: "person@example.com",
      },
      errors: ["Bearer secret-token", "safe diagnostic"],
    })).toEqual({
      event: "upload_failed",
      request: {
        body: "[redacted]",
        customerEmail: "[redacted]",
      },
      errors: ["Bearer [redacted]", "safe diagnostic"],
    });
  });

  it("suppresses automatic HTTP spans for AWS and configured storage endpoints", () => {
    registerStorageHttpEndpoint("http://minio.internal:9000");
    expect(isStorageHttpRequest({ origin: "http://minio.internal:9000" })).toBe(true);
    expect(isStorageHttpRequest({ origin: "https://bucket.s3.us-east-1.amazonaws.com" })).toBe(true);
    expect(isStorageHttpRequest({ getHeader: () => "s3.amazonaws.com" })).toBe(true);
    expect(isStorageHttpRequest({ origin: "https://api.example.test" })).toBe(false);
  });

  it("initializes as a no-op when no OTLP endpoint is configured", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
    await expect(initializeTelemetry({ serviceName: "lobbystack-test" })).resolves.toBeUndefined();
    await expect(shutdownTelemetry()).resolves.toBeUndefined();
  });

  it("leaves no timer pending after a fast shutdown", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
    await initializeTelemetry({ serviceName: "lobbystack-test" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await shutdownTelemetry();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves no timer pending after an exporter shuts down quickly", async () => {
    const receiver = createServer(async (request, response) => {
      for await (const _chunk of request) { /* Drain the request before responding. */ }
      response.writeHead(200, { "content-type": "application/x-protobuf" });
      response.end();
    });
    await new Promise<void>((resolve, reject) => {
      receiver.once("error", reject);
      receiver.listen(0, "127.0.0.1", resolve);
    });
    const address = receiver.address();
    if (!address || typeof address === "string") throw new Error("OTLP test receiver did not start.");

    try {
      await initializeTelemetry({ endpoint: `http://127.0.0.1:${address.port}`, serviceName: "lobbystack-test" });
      getLogger("telemetry-test").emit({ body: "shut down quickly" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const startedAt = Date.now();
      await shutdownTelemetry();
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await new Promise<void>((resolve, reject) => receiver.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("explicitly flushes logs owned by the logger provider", async () => {
    const paths: string[] = [];
    const receiver = createServer(async (request, response) => {
      for await (const _chunk of request) { /* Drain the request before responding. */ }
      paths.push(request.url ?? "");
      response.writeHead(200, { "content-type": "application/x-protobuf" });
      response.end();
    });

    await new Promise<void>((resolve, reject) => {
      receiver.once("error", reject);
      receiver.listen(0, "127.0.0.1", resolve);
    });
    const address = receiver.address();
    if (!address || typeof address === "string") throw new Error("OTLP test receiver did not start.");

    try {
      await initializeTelemetry({ endpoint: `http://127.0.0.1:${address.port}`, serviceName: "lobbystack-test" });
      getLogger("telemetry-test").emit({ body: "flush before exit" });

      await forceFlushTelemetryLogs();

      expect(paths).toContain("/v1/logs");
    } finally {
      await shutdownTelemetry();
      await new Promise<void>((resolve, reject) => receiver.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("exports console warnings and errors as redacted logs", async () => {
    const logBodies: string[] = [];
    const receiver = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      if (request.url === "/v1/logs") logBodies.push(body);
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });

    await new Promise<void>((resolve, reject) => {
      receiver.once("error", reject);
      receiver.listen(0, "127.0.0.1", resolve);
    });
    const address = receiver.address();
    if (!address || typeof address === "string") throw new Error("OTLP test receiver did not start.");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      await initializeTelemetry({ endpoint: `http://127.0.0.1:${address.port}`, serviceName: "lobbystack-test" });
      console.error("[worker] job failed for %s", "person@example.com");
      console.warn("[admin] slow query");

      await forceFlushTelemetryLogs();

      const exported = logBodies.join("\n");
      expect(exported).toContain("[worker] job failed for [redacted-email]");
      expect(exported).toContain("[admin] slow query");
      expect(exported).not.toContain("person@example.com");
      expect(consoleError).toHaveBeenCalledWith("[worker] job failed for %s", "person@example.com");
    } finally {
      await shutdownTelemetry();
      consoleError.mockRestore();
      consoleWarn.mockRestore();
      await new Promise<void>((resolve, reject) => receiver.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("propagates W3C trace context across async spans and exports redacted traces", async () => {
    const traceBodies: string[] = [];
    const receiver = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      if (request.url === "/v1/traces") traceBodies.push(body);
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });

    await new Promise<void>((resolve, reject) => {
      receiver.once("error", reject);
      receiver.listen(0, "127.0.0.1", resolve);
    });
    const address = receiver.address();
    if (!address || typeof address === "string") throw new Error("OTLP test receiver did not start.");

    try {
      vi.stubEnv("OTEL_TRACES_SAMPLER", "always_on");
      await initializeTelemetry({ endpoint: `http://127.0.0.1:${address.port}`, serviceName: "lobbystack-test" });

      const carrier: Record<string, string | undefined> = {};
      let parentTraceId = "";
      let childTraceId = "";
      await withSpan("parent.op", { attributes: { "customer.email": "person@example.com" } }, async (span) => {
        parentTraceId = span.spanContext().traceId;
        injectTraceContext(carrier);
      });
      await withExtractedTraceContext(carrier, async () => {
        await withSpan("child.op", {}, async (span) => {
          childTraceId = span.spanContext().traceId;
        });
      });

      expect(carrier.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
      expect(childTraceId).toBe(parentTraceId);

      await shutdownTelemetry();

      const exported = traceBodies.join("\n");
      expect(exported).toContain("parent.op");
      expect(exported).toContain("child.op");
      expect(exported).not.toContain("person@example.com");
    } finally {
      await shutdownTelemetry();
      await new Promise<void>((resolve, reject) => receiver.close((error) => error ? reject(error) : resolve()));
    }
  });
});
