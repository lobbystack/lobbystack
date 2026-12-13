// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "./accordion";

afterEach(cleanup);

it("lets a trigger with a long title shrink to its column, so the chevron stays at the end of the row", () => {
  render(
    <Accordion>
      <AccordionItem value="hours">
        <AccordionTrigger><span className="flex min-w-0 items-center"><span className="truncate">Ajoutez vos heures d'ouverture</span></span></AccordionTrigger>
        <AccordionContent>Body</AccordionContent>
      </AccordionItem>
    </Accordion>,
  );
  const trigger = screen.getByRole("button", { name: /heures/ });
  // A flex item's minimum width is its content's by default, and truncated text has the full title's width.
  expect(trigger.className.split(/\s+/)).toEqual(expect.arrayContaining(["min-w-0", "flex-1"]));
  expect(trigger.querySelector('[data-icon="inline-end"]')?.getAttribute("class")).toContain("shrink-0");
});
