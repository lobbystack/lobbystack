// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select";

afterEach(cleanup);

function IndustrySelect({ alignItemWithTrigger }: { alignItemWithTrigger?: boolean }) {
  return (
    <Select defaultOpen defaultValue="dental">
      <SelectTrigger aria-label="Industry">
        <SelectValue />
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={alignItemWithTrigger}>
        <SelectItem value="salon">Salon</SelectItem>
        <SelectItem value="dental">Dental</SelectItem>
        <SelectItem value="plumbing">Plumbing</SelectItem>
      </SelectContent>
    </Select>
  );
}

describe("SelectContent", () => {
  it("opens beside the trigger instead of over it, so short lists aren't pushed past the edge", async () => {
    render(<IndustrySelect />);
    const popup = await screen.findByRole("listbox");
    const content = popup.closest("[data-slot=select-content]") ?? popup;
    expect(content.getAttribute("data-side")).toBe("bottom");
    expect(content.getAttribute("data-align-trigger")).toBe("false");
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["Salon", "Dental", "Plumbing"]);
  });

  it("still lets a caller align the selected item with the trigger", async () => {
    render(<IndustrySelect alignItemWithTrigger />);
    const popup = await screen.findByRole("listbox");
    const content = popup.closest("[data-slot=select-content]") ?? popup;
    expect(content.getAttribute("data-align-trigger")).toBe("true");
  });
});
