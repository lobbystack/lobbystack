import { describe, expect, it } from "vitest";

import { booleanValues } from "./args";
import type { Options } from "./command";

const options: Options = {
  json: { type: "boolean" },
  profile: { type: "string", short: "p" },
  active: { type: "boolean" },
  name: { type: "string" },
};
const own: Options = { active: options.active!, name: options.name! };

describe("booleanValues", () => {
  it("rewrites true and false after the command's own boolean flags", () => {
    expect(booleanValues(["--active", "false"], options, own)).toEqual(["--no-active"]);
    expect(booleanValues(["--active", "TRUE"], options, own)).toEqual(["--active"]);
    expect(booleanValues(["--active=False"], options, own)).toEqual(["--no-active"]);
    expect(booleanValues(["--active=true"], options, own)).toEqual(["--active"]);
  });

  it("leaves everything else as it was written", () => {
    expect(booleanValues(["--active", "yes"], options, own)).toEqual(["--active", "yes"]);
    expect(booleanValues(["--active=yes"], options, own)).toEqual(["--active=yes"]);
    expect(booleanValues(["--no-active", "false"], options, own)).toEqual(["--no-active", "false"]);
    expect(booleanValues(["--json", "false"], options, own)).toEqual(["--json", "false"]);
    expect(booleanValues(["--name", "--active", "false"], options, own)).toEqual(["--name", "--active", "false"]);
    expect(booleanValues(["-p", "--active", "true"], options, own)).toEqual(["-p", "--active", "true"]);
    expect(booleanValues(["--active", "--", "false"], options, own)).toEqual(["--active", "--", "false"]);
  });

  it("keeps a true or false as an argument only while the command is short of arguments", () => {
    expect(booleanValues(["--active", "false"], options, own, 1)).toEqual(["--active", "false"]);
    expect(booleanValues(["id", "--active", "false"], options, own, 1)).toEqual(["id", "--no-active"]);
    expect(booleanValues(["--active", "true", "--active", "false"], options, own, 1)).toEqual(["--active", "true", "--no-active"]);
  });
});
