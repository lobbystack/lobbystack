// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";

import ErrorPage from "@/components/error-page";
import { createI18nInstance, getFallbackI18n } from "@/i18n";

vi.mock("@/lib/browser-error-reporting", () => ({ captureBrowserError: vi.fn() }));

afterEach(cleanup);

describe("ErrorPage", () => {
  it("speaks the dashboard's language, not the one the page loaded in", () => {
    // The fallback was set up in English, as when the page loaded with lang="en".
    document.documentElement.lang = "en";
    expect(getFallbackI18n().language).toBe("en");

    render(
      <I18nextProvider i18n={createI18nInstance({ locale: "fr" })}>
        <ErrorPage error={new Error("boom")} retry={() => {}} />
      </I18nextProvider>,
    );

    expect(screen.getByRole("heading").textContent).toBe("Une erreur est survenue. Veuillez réessayer.");
    expect(screen.getByRole("button").textContent).toBe("Réessayer le chargement");
  });

  it("follows a language change in the dashboard", async () => {
    const i18n = createI18nInstance({ locale: "en" });
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorPage error={new Error("boom")} retry={() => {}} />
      </I18nextProvider>,
    );
    expect(screen.getByRole("button").textContent).toBe("Retry loading");

    await i18n.changeLanguage("es");
    expect(await screen.findByText("Reintentar la carga")).toBeTruthy();
  });

  it("shows the message and the design system's button, which loads the page again", async () => {
    const retry = vi.fn();
    render(<ErrorPage error={new Error("boom")} retry={retry} />);
    expect(screen.getByRole("alert").getAttribute("data-slot")).toBe("error-page");
    expect(screen.getByRole("heading", { level: 1 }).className).toContain("type-title");
    const button = screen.getByRole("button", { name: "Retry loading" });
    expect(button.getAttribute("data-slot")).toBe("button");
    button.click();
    expect(retry).toHaveBeenCalledOnce();
  });

  it("falls back to the document language outside the providers", () => {
    render(<ErrorPage error={new Error("boom")} retry={() => {}} />);
    expect(screen.getByRole("button").textContent).toBe("Retry loading");
  });
});
