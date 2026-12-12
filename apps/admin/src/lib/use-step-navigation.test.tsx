// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

/** The browser's history as Next's router changes it: push adds an entry, replace swaps the current one. */
const history = vi.hoisted(() => {
  const entries: string[] = [];
  return {
    entries,
    router: {
      push: vi.fn((href: string) => { entries.push(href); }),
      replace: vi.fn((href: string) => { entries[entries.length - 1] = href; }),
      prefetch: vi.fn(),
    },
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => history.router }));

import { useStepNavigation } from "./use-step-navigation";

describe("moving through onboarding", () => {
  it("keeps one history entry, so back from the number step leaves onboarding in one press", async () => {
    history.entries.splice(0, history.entries.length, "/signup", "/onboarding/business");
    const { result } = renderHook(() => useStepNavigation());
    for (const step of ["/onboarding/website", "/onboarding/reading?documentId=document-1", "/onboarding/language", "/onboarding/number"]) {
      await act(async () => { result.current.navigate(step); });
    }
    expect(history.router.push).not.toHaveBeenCalled();
    expect(history.entries).toEqual(["/signup", "/onboarding/number"]);
    // Back lands on the page before onboarding, with no earlier step to send forward again.
    history.entries.pop();
    expect(history.entries.at(-1)).toBe("/signup");
  });
});
