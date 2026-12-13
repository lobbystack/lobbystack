import { describe, expect, it } from "vitest";

import { transferResult } from "./callActions";

describe("transferResult", () => {
  it.each([
    [null, null, true, null],
    ["completed", "transfer_completed", true, "connected"],
    ["referred", null, true, "handed_off"],
    ["referred", "transfer_busy", true, "busy"],
    ["failed", "transfer_busy", true, "busy"],
    ["failed", null, true, "failed"],
    ["released", null, true, "limit_reached"],
    ["requested", null, true, "failed"],
    ["preparing", null, false, "in_progress"],
  ] as const)("reads %s with end reason %s as %s", (transferState, disposition, ended, expected) => {
    expect(transferResult({ transferState, disposition, ended })).toBe(expected);
  });
});
