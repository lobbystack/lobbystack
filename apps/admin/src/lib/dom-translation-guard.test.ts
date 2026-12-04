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

  it("skips a call on a node that moved, and warns once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const parent = document.createElement("button");
    const text = parent.appendChild(document.createTextNode("Save"));
    // What translation does: the text moves into a <font> inside the same parent.
    const font = parent.appendChild(document.createElement("font"));
    font.appendChild(text);

    expect(() => parent.removeChild(text)).not.toThrow();
    expect(text.parentNode).toBe(font);

    const icon = document.createElement("svg");
    expect(() => parent.insertBefore(icon, text)).not.toThrow();
    expect(icon.parentNode).toBeNull();

    expect(parent.removeChild(text)).toBe(text);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("different parent");
  });

  it("still throws on calls the DOM rejects for other reasons", () => {
    const parent = document.createElement("div");
    const child = parent.appendChild(document.createElement("span"));
    expect(() => child.insertBefore(parent, null)).toThrow();
  });
});
