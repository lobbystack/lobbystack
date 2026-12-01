// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfirmActionDialog } from "./confirm-action-dialog";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(cleanup);

const props = { cancelLabel: "Cancel", confirmLabel: "Unblock contact", onConfirm: vi.fn(), onOpenChange: vi.fn(), open: true, title: "Unblock contact?" };

describe("ConfirmActionDialog", () => {
  it("describes the dialog with its description", async () => {
    render(<ConfirmActionDialog {...props} description="Your agent hangs up on their calls." />);
    const dialog = await screen.findByRole("alertdialog", { name: "Unblock contact?" });
    const describedBy = dialog.getAttribute("aria-describedby");
    expect(describedBy ? document.getElementById(describedBy)?.textContent : null).toBe("Your agent hangs up on their calls.");
  });

  it("opens on the title and buttons when there's no description", async () => {
    render(<ConfirmActionDialog {...props} />);
    const dialog = await screen.findByRole("alertdialog", { name: "Unblock contact?" });
    expect(dialog.getAttribute("aria-describedby")).toBeNull();
    expect(dialog.querySelector("[data-slot=alert-dialog-description]")).toBeNull();
    expect(screen.getByRole("button", { name: "Unblock contact" })).toBeTruthy();
  });
});
