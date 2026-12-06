import { describe, expect, it } from "vitest";

import { LINEAR_TIME_TEST_TIMEOUT_MS, MAX_LINEAR_RATIO, expectLinearTime } from "./linearTime.testing";

// Counts the characters equal to the one after them, in one pass.
const linearScan = (text: string) => {
  let count = 0;
  for (let index = 1; index < text.length; index += 1) if (text[index] === text[index - 1]) count += 1;
  return count;
};

// Counts the pairs of equal characters, comparing every pair.
const quadraticScan = (text: string) => {
  let count = 0;
  for (let first = 0; first < text.length; first += 1) {
    for (let second = first + 1; second < text.length; second += 1) if (text[first] === text[second]) count += 1;
  }
  return count;
};

// Backtracks from every start position: a run of n slashes with no match at the end costs about n²/2 steps.
const trailingSlashesByRegex = (text: string) => /\/+$/u.test(text);

describe("expectLinearTime", () => {
  it("passes a single pass over the input", () => {
    const growth = expectLinearTime({ input: (size) => "ab".repeat(size), run: linearScan });
    expect(growth.ratio).toBeLessThanOrEqual(MAX_LINEAR_RATIO);
  }, LINEAR_TIME_TEST_TIMEOUT_MS);

  it("passes a regex with one unambiguous quantifier", () => {
    expectLinearTime({ input: (size) => `${"a//".repeat(size)}x`, run: (text) => text.replace(/\/+/gu, "/") });
  }, LINEAR_TIME_TEST_TIMEOUT_MS);

  it("fails a nested loop over the input", () => {
    expect(() => expectLinearTime({ input: (size) => "ab".repeat(size), run: quadraticScan, startSize: 100 })).toThrow(/Expected linear time/u);
  }, LINEAR_TIME_TEST_TIMEOUT_MS);

  it("fails a regex that backtracks on a long run with no match", () => {
    expect(() => expectLinearTime({ input: (size) => `${"/".repeat(size)}x`, run: trailingSlashesByRegex, startSize: 100 })).toThrow(/Expected linear time/u);
  }, LINEAR_TIME_TEST_TIMEOUT_MS);
});
