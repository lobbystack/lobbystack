import { describe, expect, it } from "vitest";

import { slugFromName } from "./slugs";
import { LINEAR_TIME_TEST_TIMEOUT_MS, expectLinearTime } from "./linearTime.testing";

// The regex chain slugFromName replaced, kept here to check it gives the same slugs.
function regexSlug(name: string, maxLength: number): string {
  return name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, maxLength).replace(/-+$/, "");
}

describe("slugFromName", () => {
  it.each([
    ["Bright Desk!", "bright-desk"],
    ["Coupe & Couleur", "coupe-couleur"],
    ["Électricité Générale", "electricite-generale"],
    ["  --Hello--World--  ", "hello-world"],
    ["30-min consult", "30-min-consult"],
    ["Ｆｕｌｌ ｗｉｄｔｈ", "full-width"],
    ["Café 😀 Bar", "cafe-bar"],
    ["Straße", "stra-e"],
    ["é-́-x", "e-x"],
  ])("turns %j into %j", (name, slug) => {
    expect(slugFromName(name, 100)).toBe(slug);
    expect(slugFromName(name, 100)).toBe(regexSlug(name, 100));
  });

  it("returns an empty string when the name has no letters or digits", () => {
    expect(slugFromName("", 100)).toBe("");
    expect(slugFromName("!!! --- ???", 100)).toBe("");
    expect(slugFromName("日本語", 100)).toBe("");
  });

  it("caps the length without ending on a hyphen", () => {
    expect(slugFromName("abc def", 3)).toBe("abc");
    expect(slugFromName("abc def", 4)).toBe("abc");
    expect(slugFromName("abc def", 5)).toBe("abc-d");
    expect(slugFromName("a".repeat(150), 100)).toBe("a".repeat(100));
    expect(slugFromName("abc", 0)).toBe("");
  });

  it("stays fast on long runs of hyphens and other separators", () => {
    for (const name of [(size: number) => "-".repeat(size), (size: number) => `${"-".repeat(size)}a${"-".repeat(size)}`, (size: number) => `a${"-".repeat(size)}b${" ".repeat(size)}c`]) {
      expectLinearTime({ input: name, run: (value) => slugFromName(value, 100) });
    }
    const hyphens = "-".repeat(200_000);
    expect(slugFromName(hyphens, 100)).toBe("");
    expect(slugFromName(`${hyphens}a${hyphens}`, 100)).toBe("a");
    expect(slugFromName(`a${hyphens}b${" ".repeat(200_000)}c`, 100)).toBe("a-b-c");
  }, LINEAR_TIME_TEST_TIMEOUT_MS);
});
