import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ guide: vi.fn(), snapshot: vi.fn() }));
vi.mock("@lobbystack/domain", async (original) => ({
  ...(await original<typeof import("@lobbystack/domain")>()),
  loadSetupGuideInTransaction: mocks.guide,
  getBusinessSnapshotForAgent: mocks.snapshot,
}));
vi.mock("@/lib/domain-context", () => ({ createWorkerDomainContext: () => ({ db: {} }) }));
vi.mock("@/lib/operator-request", () => import("@/lib/operator-request.fake"));

import { fakeOperator, resetFakeOperator } from "@/lib/operator-request.fake";
import { GET } from "./route";

const classic = { variant: "classic", skippedSteps: [], forwarding: undefined, numberLost: false, fullScanDocumentId: null, siteStep: "website", steps: { website: "needs setup", sources: "needs setup", testCall: "needs setup", phoneNumber: "needs setup", fullScan: "complete" }, numberSteps: {} };

async function stepIds(country?: string): Promise<string[]> {
  const response = await GET(new Request("https://app.example/api/setup?businessId=biz_1", { headers: country ? { "cf-ipcountry": country } : {} }));
  return ((await response.json()) as { steps: Array<{ id: string }> }).steps.map((step) => step.id);
}

beforeEach(() => {
  vi.resetAllMocks();
  resetFakeOperator();
  Object.assign(fakeOperator, { businessId: "biz_1", tx: {} });
  mocks.guide.mockResolvedValue(classic);
  mocks.snapshot.mockResolvedValue({ contactChannels: {}, agents: [] });
  vi.stubEnv("DEPLOYMENT_MODE", "cloud");
  vi.stubEnv("TRUSTED_CLIENT_COUNTRY_HEADER", "cf-ipcountry");
  vi.stubEnv("NUMBER_REGISTRATION_COUNTRIES", "");
});
afterEach(() => vi.unstubAllEnvs());

it("lists hearing the agent where this browser can call", async () => {
  expect(await stepIds("US")).toEqual(["website", "sources", "testCall", "phoneNumber"]);
  expect(await stepIds()).toContain("testCall");
});

it("leaves out a call step the operator could never finish", async () => {
  expect(await stepIds("BD")).toEqual(["website", "sources", "phoneNumber"]);
});
