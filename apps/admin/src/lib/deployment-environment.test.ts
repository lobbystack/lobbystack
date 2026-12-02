import { expect, it } from "vitest";

import { deploymentEnvironment } from "./deployment-environment";

it("names staging by its app URL and falls back to Railway's name, then NODE_ENV", () => {
  expect(deploymentEnvironment({ APP_BASE_URL: "https://staging.lobbystack.com", NODE_ENV: "production" })).toBe("staging");
  expect(deploymentEnvironment({ APP_BASE_URL: "https://app.lobbystack.com", NODE_ENV: "production" })).toBe("production");
  expect(deploymentEnvironment({ RAILWAY_ENVIRONMENT_NAME: "staging", NODE_ENV: "production" })).toBe("staging");
  expect(deploymentEnvironment({ APP_BASE_URL: "not a url", NODE_ENV: "production" })).toBe("production");
  expect(deploymentEnvironment({ APP_BASE_URL: "https://staging.lobbystack.com.example.test" })).toBe("development");
});
