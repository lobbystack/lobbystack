import { describe, expect, it } from "vitest";

import { deploymentEnvironment } from "./deployment-environment";

describe("deploymentEnvironment", () => {
  it("prefers the name the release baked in, then Railway's, then NODE_ENV", () => {
    expect(deploymentEnvironment({ DEPLOYMENT_ENVIRONMENT: "staging", RAILWAY_ENVIRONMENT_NAME: "production", NODE_ENV: "production" })).toBe("staging");
    expect(deploymentEnvironment({ RAILWAY_ENVIRONMENT_NAME: "staging", NODE_ENV: "production" })).toBe("staging");
    expect(deploymentEnvironment({ NODE_ENV: "production" })).toBe("production");
    expect(deploymentEnvironment({})).toBe("development");
  });

  it("treats an empty value as unset, as an image built without the argument has", () => {
    expect(deploymentEnvironment({ DEPLOYMENT_ENVIRONMENT: "", RAILWAY_ENVIRONMENT_NAME: "", NODE_ENV: "production" })).toBe("production");
  });
});
