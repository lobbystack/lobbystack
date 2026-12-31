import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL("../../", import.meta.url));

export default defineConfig({
  // Test against workspace sources: built packages nest their output under
  // dist/<package>/src, which their package.json entry points don't match.
  resolve: {
    alias: {
      "@lobbystack/contracts": `${root}/packages/contracts/src/index.ts`,
      "@lobbystack/db": `${root}/packages/db/src/index.ts`,
      "@lobbystack/providers/ai": `${root}/packages/providers/src/ai`,
      "@lobbystack/providers/storage": `${root}/packages/providers/src/storage`,
      "@lobbystack/providers/email": `${root}/packages/providers/src/email`,
      "@lobbystack/providers/telephony": `${root}/packages/providers/src/telephony`,
      "@lobbystack/providers/telnyx": `${root}/packages/providers/src/telnyx`,
      "@lobbystack/providers/twilio": `${root}/packages/providers/src/twilio`,
      "@lobbystack/providers/calendar": `${root}/packages/providers/src/calendar.ts`,
      "@lobbystack/domain": `${root}/packages/domain/src/index.ts`,
      "@lobbystack/providers/crawling/firecrawl": `${root}/packages/providers/src/crawling/firecrawl.ts`,
      "@lobbystack/providers/crawling/pageMarkdown": `${root}/packages/providers/src/crawling/pageMarkdown.ts`,
      "@lobbystack/providers/crawling/urlSafety": `${root}/packages/providers/src/crawling/urlSafety.ts`,
      "@lobbystack/providers/crypto/secretBox": `${root}/packages/providers/src/crypto/secretBox.ts`,
      "@lobbystack/providers/crypto/signedPayload": `${root}/packages/providers/src/crypto/signedPayload.ts`,
      "@lobbystack/providers/customHostnames/customHostnames": `${root}/packages/providers/src/customHostnames/customHostnames.ts`,
      "@lobbystack/providers/customHostnames/fakeCustomHostnames": `${root}/packages/providers/src/customHostnames/fakeCustomHostnames.ts`,
      "@lobbystack/providers/instagram/instagram": `${root}/packages/providers/src/instagram/instagram.ts`,
      "@lobbystack/providers/stripe/fakeStripeConnect": `${root}/packages/providers/src/stripe/fakeStripeConnect.ts`,
      "@lobbystack/shared": `${root}/packages/shared/src/index.ts`,
      "@lobbystack/telemetry/node": `${root}/packages/telemetry/src/node.ts`,
      "@lobbystack/telemetry": `${root}/packages/telemetry/src/index.ts`,
    },
  },
  test: { include: ["src/**/*.test.ts"] },
});
