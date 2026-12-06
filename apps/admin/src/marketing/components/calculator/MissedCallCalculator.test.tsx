// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import { MissedCallCalculator } from "./MissedCallCalculator";

afterEach(cleanup);

function shownTrade() {
  return screen.getByRole("combobox").querySelector("[data-slot=select-value]")?.textContent;
}

describe("MissedCallCalculator", () => {
  it.each([
    ["en", "Other trade"],
    ["fr", "Autre métier"],
    ["es", "Otro oficio"],
    ["sr", "Druga delatnost"],
  ] as const)("shows the default trade in the visitor's language (%s)", (locale, label) => {
    render(<MissedCallCalculator locale={locale} />);
    expect(shownTrade()).toBe(label);
  });

  it("shows a picked trade's translated label in the field", async () => {
    render(<MissedCallCalculator locale="fr" />);
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(await screen.findByRole("option", { name: "Plomberie" }));
    expect(shownTrade()).toBe("Plomberie");
  });
});
