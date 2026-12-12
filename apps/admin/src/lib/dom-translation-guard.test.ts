// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { installDomTranslationGuard } from "@/lib/dom-translation-guard";

const originalRemoveChild = Node.prototype.removeChild;
const originalInsertBefore = Node.prototype.insertBefore;

beforeAll(() => {
  installDomTranslationGuard();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("installDomTranslationGuard", () => {
  it("patches the DOM once", () => {
    const { removeChild, insertBefore } = Node.prototype;
    expect(removeChild).not.toBe(originalRemoveChild);
    expect(insertBefore).not.toBe(originalInsertBefore);
    installDomTranslationGuard();
    expect(Node.prototype.removeChild).toBe(removeChild);
    expect(Node.prototype.insertBefore).toBe(insertBefore);
  });

  it("removes and inserts children as before when the parent matches", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const parent = document.createElement("div");
    const first = parent.appendChild(document.createTextNode("first"));
    const second = document.createElement("span");

    expect(parent.insertBefore(second, first)).toBe(second);
    expect([...parent.childNodes]).toEqual([second, first]);
    expect(parent.insertBefore(document.createElement("b"), null).nodeName).toBe("B");
    expect(parent.removeChild(first)).toBe(first);
    expect([...parent.childNodes].map((node) => node.nodeName)).toEqual(["SPAN", "B"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("skips removing a node that moved, inserts before the <font> that holds it, and warns once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const parent = document.createElement("button");
    const text = parent.appendChild(document.createTextNode("Save"));
    // What translation does: the text moves into a <font> inside the same parent.
    const font = parent.appendChild(document.createElement("font"));
    font.appendChild(text);

    expect(() => parent.removeChild(text)).not.toThrow();
    expect(text.parentNode).toBe(font);

    const icon = document.createElement("svg");
    expect(parent.insertBefore(icon, text)).toBe(icon);
    // The icon lands where the text stood, not dropped.
    expect([...parent.childNodes]).toEqual([icon, font]);

    expect(parent.removeChild(text)).toBe(text);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("different parent");
  });

  it("inserts before the moved node's outermost wrapper that is still a child, and skips a node that left the parent", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const parent = document.createElement("p");
    const before = parent.appendChild(document.createElement("b"));
    const outer = parent.appendChild(document.createElement("font"));
    const inner = outer.appendChild(document.createElement("font"));
    const text = inner.appendChild(document.createTextNode("Hello"));
    const added = document.createElement("i");
    parent.insertBefore(added, text);
    expect([...parent.childNodes]).toEqual([before, added, outer]);

    const elsewhere = document.createElement("div").appendChild(document.createTextNode("Gone"));
    const lost = document.createElement("i");
    expect(parent.insertBefore(lost, elsewhere)).toBe(lost);
    expect(lost.parentNode).toBeNull();
  });

  it("still throws on calls the DOM rejects for other reasons", () => {
    const parent = document.createElement("div");
    const child = parent.appendChild(document.createElement("span"));
    expect(() => child.insertBefore(parent, null)).toThrow();
  });
});
