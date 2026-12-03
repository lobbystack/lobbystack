import { describe, expect, it } from "vitest";

import { smsSenderKind } from "./trialEarlyText";

describe("a text's sender kind", () => {
  it.each(["32665", "898287", "+32665", "12345678"])("calls %s a short code", (from) => {
    expect(smsSenderKind(from)).toBe("short_code");
  });

  it.each(["Verify", "GOOGLE", "Acme-2FA", "INFO123"])("calls %s alphanumeric", (from) => {
    expect(smsSenderKind(from)).toBe("alphanumeric");
  });

  it.each(["+14165550123", "+447700900123", "+6831234", "14165550123"])("calls %s a phone number", (from) => {
    expect(smsSenderKind(from)).toBe("phone_number");
  });
});
