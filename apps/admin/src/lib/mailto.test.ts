import { describe, expect, it } from "vitest";

import { mailtoHref } from "./mailto";

describe("mailtoHref", () => {
  it("links a plain address", () => {
    expect(mailtoHref("ada@example.com")).toBe("mailto:ada@example.com");
    expect(mailtoHref(" ada.lovelace+calls@example.co.uk ")).toBe("mailto:ada.lovelace%2Bcalls@example.co.uk");
  });

  it.each([
    "ada@example.com?cc=boss@example.com",
    "ada@example.com&body=hi",
    "ada@example.com?subject=Refund&body=Send%20it",
    "ada@example.com,eve@example.com",
    "ada@example.com;eve@example.com",
    "ada @example.com",
    "ada@example.com\nBcc: eve@example.com",
    "ada%40example.com",
    "\"ada\"@example.com",
    "javascript:alert(1)@example.com",
    "ada@eve@example.com",
    "@example.com",
    "ada@",
    "ada",
    "",
  ])("gives no link for %j", (value) => {
    expect(mailtoHref(value)).toBeNull();
  });

  it("gives no link for nothing", () => {
    expect(mailtoHref(undefined)).toBeNull();
    expect(mailtoHref(null)).toBeNull();
  });
});
