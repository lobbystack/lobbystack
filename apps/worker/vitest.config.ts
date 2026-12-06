import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL("../../", import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@lobbystack/agent-core": `${root}/packages/agent-core/src/index.ts`,
      "@lobbystack/contracts": `${root}/packages/contracts/src/index.ts`,
      "@lobbystack/db": `${root}/packages/db/src/index.ts`,
      "@lobbystack/domain": `${root}/packages/domain/src/index.ts`,
      "@lobbystack/jobs": `${root}/packages/jobs/src/index.ts`,
      "@lobbystack/providers/ai/embeddingProvider": `${root}/packages/providers/src/ai/embeddingProvider.ts`,
      "@lobbystack/providers/ai/knowledgeReranker": `${root}/packages/providers/src/ai/knowledgeReranker.ts`,
      "@lobbystack/providers/crawling/firecrawl": `${root}/packages/providers/src/crawling/firecrawl.ts`,
      "@lobbystack/providers/crawling/pageChanges": `${root}/packages/providers/src/crawling/pageChanges.ts`,
      "@lobbystack/providers/crawling/pageMarkdown": `${root}/packages/providers/src/crawling/pageMarkdown.ts`,
      "@lobbystack/providers/crawling/pageSelection": `${root}/packages/providers/src/crawling/pageSelection.ts`,
      "@lobbystack/providers/crawling/publicFetch": `${root}/packages/providers/src/crawling/publicFetch.ts`,
      "@lobbystack/providers/crawling/urlSafety": `${root}/packages/providers/src/crawling/urlSafety.ts`,
      "@lobbystack/providers/crypto/secretBox": `${root}/packages/providers/src/crypto/secretBox.ts`,
      "@lobbystack/providers/crypto/signedPayload": `${root}/packages/providers/src/crypto/signedPayload.ts`,
      "@lobbystack/providers/customHostnames/customHostnames": `${root}/packages/providers/src/customHostnames/customHostnames.ts`,
      "@lobbystack/providers/customHostnames/fakeCustomHostnames": `${root}/packages/providers/src/customHostnames/fakeCustomHostnames.ts`,
      "@lobbystack/providers/email/smtp": `${root}/packages/providers/src/email/smtp.ts`,
      "@lobbystack/providers/calcom/calendar": `${root}/packages/providers/src/calcom/calendar.ts`,
      "@lobbystack/providers/calendly/calendar": `${root}/packages/providers/src/calendly/calendar.ts`,
      "@lobbystack/providers/calendar": `${root}/packages/providers/src/calendar.ts`,
      "@lobbystack/providers/google/calendar": `${root}/packages/providers/src/google/calendar.ts`,
      "@lobbystack/providers/instagram/instagram": `${root}/packages/providers/src/instagram/instagram.ts`,
      "@lobbystack/providers/polar/polarBilling": `${root}/packages/providers/src/polar/polarBilling.ts`,
      "@lobbystack/providers/stripe/fakeStripeConnect": `${root}/packages/providers/src/stripe/fakeStripeConnect.ts`,
      "@lobbystack/providers/stripe/stripeConnect": `${root}/packages/providers/src/stripe/stripeConnect.ts`,
      "@lobbystack/providers/storage/provider": `${root}/packages/providers/src/storage/provider.ts`,
      "@lobbystack/providers/telephony": `${root}/packages/providers/src/telephony`,
      "@lobbystack/providers/telnyx": `${root}/packages/providers/src/telnyx`,
      "@lobbystack/providers/twilio": `${root}/packages/providers/src/twilio`,
      "@lobbystack/providers/twilio/twilioProvider": `${root}/packages/providers/src/twilio/twilioProvider.ts`,
      "@lobbystack/providers": `${root}/packages/providers/src/index.ts`,
      "@lobbystack/shared": `${root}/packages/shared/src/index.ts`,
      "@lobbystack/telemetry/node": `${root}/packages/telemetry/src/node.ts`,
      "@lobbystack/telemetry": `${root}/packages/telemetry/src/index.ts`,
    },
  },
  test: {
    environment: "node",
    exclude: ["**/node_modules/**", "**/dist/**"],
  },
});
