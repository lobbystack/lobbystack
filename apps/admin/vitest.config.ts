import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL("../../", import.meta.url));
const src = fileURLToPath(new URL("./src", import.meta.url));

export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  resolve: {
    alias: {
      "@lobbystack/shared/product-capabilities": `${root}/packages/shared/src/product-capabilities.ts`,
      "@lobbystack/shared/plan-cards": `${root}/packages/shared/src/planCards.ts`,
      "@lobbystack/shared/plan-comparison": `${root}/packages/shared/src/planComparison.ts`,
      "@lobbystack/shared/locales": `${root}/packages/shared/src/locales.ts`,
      "@lobbystack/shared": `${root}/packages/shared/src/index.ts`,
      "@lobbystack/contracts": `${root}/packages/contracts/src/index.ts`,
      "@lobbystack/db": `${root}/packages/db/src/index.ts`,
      "@lobbystack/domain/brands": `${root}/packages/domain/src/server/brands.ts`,
      "@lobbystack/domain/numberTrialMarks": `${root}/packages/domain/src/server/numberTrialMarks.ts`,
      "@lobbystack/domain/partners": `${root}/packages/domain/src/server/partners.ts`,
      "@lobbystack/domain/publicApi/platformKeys": `${root}/packages/domain/src/server/publicApi/platformKeys.ts`,
      "@lobbystack/domain/publicApi/webhooks": `${root}/packages/domain/src/server/publicApi/webhooks.ts`,
      "@lobbystack/domain/startupConfig": `${root}/packages/domain/src/server/startupConfig.ts`,
      "@lobbystack/domain": `${root}/packages/domain/src/index.ts`,
      "@lobbystack/jobs": `${root}/packages/jobs/src/index.ts`,
      "@lobbystack/agent-core": `${root}/packages/agent-core/src`,
      "@lobbystack/providers/ai/embeddingProvider": `${root}/packages/providers/src/ai/embeddingProvider.ts`,
      "@lobbystack/providers/ai/knowledgeReranker": `${root}/packages/providers/src/ai/knowledgeReranker.ts`,
      "@lobbystack/providers/calendar": `${root}/packages/providers/src/calendar.ts`,
      "@lobbystack/providers/storage/config": `${root}/packages/providers/src/storage/config.ts`,
      "@lobbystack/providers/storage/local": `${root}/packages/providers/src/storage/local.ts`,
      "@lobbystack/providers/crawling/urlSafety": `${root}/packages/providers/src/crawling/urlSafety.ts`,
      "@lobbystack/providers/crypto/secretBox": `${root}/packages/providers/src/crypto/secretBox.ts`,
      "@lobbystack/providers/crypto/signedPayload": `${root}/packages/providers/src/crypto/signedPayload.ts`,
      "@lobbystack/providers/instagram/instagram": `${root}/packages/providers/src/instagram/instagram.ts`,
      "@lobbystack/providers/storage/provider": `${root}/packages/providers/src/storage/provider.ts`,
      "@lobbystack/providers/storage/range": `${root}/packages/providers/src/storage/range.ts`,
      "@lobbystack/providers/stripe/stripeConnect": `${root}/packages/providers/src/stripe/stripeConnect.ts`,
      "@lobbystack/providers/stripe/fakeStripeConnect": `${root}/packages/providers/src/stripe/fakeStripeConnect.ts`,
      "@lobbystack/providers/telephony": `${root}/packages/providers/src/telephony`,
      "@lobbystack/providers/telnyx": `${root}/packages/providers/src/telnyx`,
      "@lobbystack/providers/twilio": `${root}/packages/providers/src/twilio`,
      "@lobbystack/providers/twilio/webhookSecurity": `${root}/packages/providers/src/twilio/webhookSecurity.ts`,
      "@lobbystack/telemetry/node": `${root}/packages/telemetry/src/node.ts`,
      "@lobbystack/telemetry/browser": `${root}/packages/telemetry/src/browser.ts`,
      "@lobbystack/telemetry/testing": `${root}/packages/telemetry/src/testing.ts`,
      "@lobbystack/telemetry": `${root}/packages/telemetry/src/index.ts`,
      "@": src,
    },
  },
  test: {
    environment: "node",
    exclude: ["**/node_modules/**", "**/.git/**", "**/.next/**"],
    setupFiles: ["./vitest.setup.ts"],
    // Component suites drive user-event and route navigation; the 5s default is
    // flaky when all workspaces run concurrently under `pnpm -r test`.
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});
