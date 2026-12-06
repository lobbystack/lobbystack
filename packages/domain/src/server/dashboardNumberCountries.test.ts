import { describe, expect, it } from "vitest";

import { dashboardNumberCountries } from "./dashboardNumberCountries";

// US, Canada and Puerto Rico need no registration. The UK needs a Twilio bundle, which this deployment has.
const deployment = { TWILIO_GB_BUNDLE_SID: "BU1" };

describe("dashboardNumberCountries", () => {
  it("lists every country the deployment sells numbers in when the person's numbers aren't locked", () => {
    expect(dashboardNumberCountries({ locked: false, workspaceCountry: "FR" }, deployment)).toEqual(["US", "CA", "PR", "GB"]);
    expect(dashboardNumberCountries({ locked: false, workspaceCountry: null }, {})).toEqual(["US", "CA", "PR"]);
  });

  it("lists only the workspace's own country when the numbers are locked to it", () => {
    expect(dashboardNumberCountries({ locked: true, workspaceCountry: "CA" }, deployment)).toEqual(["CA"]);
    expect(dashboardNumberCountries({ locked: true, workspaceCountry: "gb" }, deployment)).toEqual(["GB"]);
  });

  it("lists no country when the locked country has no numbers here, or can't be told", () => {
    // New Zealand needs a bundle and an address this deployment doesn't have.
    expect(dashboardNumberCountries({ locked: true, workspaceCountry: "NZ" }, deployment)).toEqual([]);
    expect(dashboardNumberCountries({ locked: true, workspaceCountry: "FR" }, deployment)).toEqual([]);
    expect(dashboardNumberCountries({ locked: true, workspaceCountry: null }, deployment)).toEqual([]);
  });
});
