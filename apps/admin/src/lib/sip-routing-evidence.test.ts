import { describe, expect, it } from "vitest";

import { hasSipForwardingLoop } from "./sip-routing-evidence";

const DIALLED = "+15815550100";
const OWNER = "+14185550199";
const SECOND_LINE = "+14185550111";

describe("hasSipForwardingLoop", () => {
  it("returns false for a direct call with no forwarding headers", () => {
    expect(hasSipForwardingLoop([{ name: "To", value: `<sip:${DIALLED}@sip.telnyx.com>` }], DIALLED)).toBe(false);
  });

  it("returns false for a single forwarded hop", () => {
    expect(hasSipForwardingLoop([
      { name: "Diversion", value: `<sip:${OWNER}@carrier.example>;reason=no-answer` },
      { name: "To", value: `<sip:${DIALLED}@sip.twilio.com>` },
    ], DIALLED)).toBe(false);
  });

  it("returns false for multi-hop forwarding without a cycle", () => {
    expect(hasSipForwardingLoop([
      { name: "Diversion", value: `<sip:${SECOND_LINE}@carrier.example>;reason=unconditional` },
      { name: "Diversion", value: `<sip:${OWNER}@carrier.example>;reason=no-answer, <sip:${DIALLED}@twilio.example>` },
    ], DIALLED)).toBe(false);
  });

  it("returns false when a carrier includes both Diversion and History-Info once for a single forward", () => {
    expect(hasSipForwardingLoop([
      { name: "Diversion", value: `<sip:${OWNER}@carrier.example>;reason=unconditional` },
      { name: "History-Info", value: `<sip:${OWNER}@carrier.example>;index=1, <sip:${DIALLED}@sip.twilio.com>;index=1.1` },
    ], DIALLED)).toBe(false);
  });

  it("returns true when Diversion repeats a number", () => {
    expect(hasSipForwardingLoop([
      { name: "Diversion", value: `<sip:${OWNER}@carrier.example>;reason=unconditional` },
      { name: "Diversion", value: `<sip:${DIALLED}@twilio.example>;reason=deflection` },
      { name: "Diversion", value: `<sip:${OWNER}@carrier.example>;reason=no-answer` },
    ], DIALLED)).toBe(true);
    expect(hasSipForwardingLoop([
      { name: "diversion", value: `<sip:${DIALLED}@twilio.example>, <sip:${OWNER}@carrier.example>, <sip:${DIALLED}@twilio.example>` },
    ], DIALLED)).toBe(true);
  });

  it("returns true when History-Info repeats the dialled number", () => {
    expect(hasSipForwardingLoop([
      { name: "History-Info", value: `<sip:${OWNER}@carrier.example>;index=1, <sip:${DIALLED}@sip.twilio.com>;index=1.1, <sip:${OWNER}@carrier.example>;index=1.1.1, <sip:${DIALLED}@sip.twilio.com>;index=1.1.1.1` },
    ], DIALLED)).toBe(true);
  });
});
