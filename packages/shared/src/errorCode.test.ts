import { describe, expect, it } from "vitest";

import { errorCode } from "./errorCode";

describe("errorCode", () => {
  it("reads the error's own code, or the first one down its causes", () => {
    expect(errorCode(Object.assign(new Error("refused"), { code: "checkout_in_progress" }))).toBe("checkout_in_progress");
    expect(errorCode(new Error("Failed query", { cause: Object.assign(new Error("forbidden"), { code: "42501" }) }))).toBe("42501");
    expect(errorCode(new Error("plain"))).toBeUndefined();
    expect(errorCode("text")).toBeUndefined();
  });

  it("stops on a cause that points back at itself", () => {
    const looped = new Error("loop") as Error & { cause?: unknown };
    looped.cause = looped;
    expect(errorCode(looped)).toBeUndefined();
  });
});
