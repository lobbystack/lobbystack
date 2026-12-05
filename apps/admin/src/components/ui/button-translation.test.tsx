// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { Plus } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Button } from "@/components/ui/button";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/**
 * Does to a label what Chrome's page translation does: the text node moves into
 * a <font> element that holds the translation, so React's node has a new parent.
 */
function translate(root: HTMLElement, from: string, to: string) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeValue !== from) continue;
    const outer = document.createElement("font");
    const inner = document.createElement("font");
    outer.append(inner);
    node.parentNode!.insertBefore(outer, node);
    inner.append(node);
    node.nodeValue = to;
    return;
  }
  throw new Error(`No text node reads "${from}".`);
}

/** Renders, and collects the errors React reports instead of throwing them. */
function renderReportingErrors(ui: React.ReactElement) {
  const errors: unknown[] = [];
  const onError = (event: ErrorEvent) => { errors.push(event.error); event.preventDefault(); };
  window.addEventListener("error", onError);
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args[0]); });
  const view = render(ui);
  return { ...view, errors, stop: () => window.removeEventListener("error", onError) };
}

describe("Button under page translation", () => {
  it("toggles loading with a loading label after the label was translated", () => {
    const view = renderReportingErrors(<Button loadingLabel="Saving">Save</Button>);
    translate(screen.getByRole("button"), "Save", "Guardar");

    act(() => view.rerender(<Button loading loadingLabel="Saving">Save</Button>));
    expect(screen.getByRole("button").textContent).toBe("Saving");
    expect(screen.getByRole("button").querySelector(".animate-spin")).toBeTruthy();

    act(() => view.rerender(<Button loadingLabel="Saving">Save</Button>));
    view.stop();
    expect(view.errors).toEqual([]);
    expect(screen.getByRole("button").textContent).toBe("Save");
    expect(screen.getByRole("button").querySelector(".animate-spin")).toBeNull();
  });

  it("keeps the translated label when loading has no label of its own", () => {
    const view = renderReportingErrors(<Button><Plus />Save</Button>);
    translate(screen.getByRole("button"), "Save", "Guardar");

    act(() => view.rerender(<Button loading><Plus />Save</Button>));
    expect(screen.getByRole("button").textContent).toBe("Guardar");

    act(() => view.rerender(<Button><Plus />Save</Button>));
    view.stop();
    expect(view.errors).toEqual([]);
    expect(screen.getByRole("button").textContent).toBe("Guardar");
    expect(screen.getByRole("button").querySelector(".animate-spin")).toBeNull();
  });
});
