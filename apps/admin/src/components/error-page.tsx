"use client";

import { useContext, useEffect } from "react";
import { I18nContext, useTranslation } from "react-i18next";
import { RotateCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { captureBrowserError } from "@/lib/browser-error-reporting";
import { getFallbackI18n } from "@/i18n";

/**
 * What a page shows when it fails: the message and a button that loads it
 * again, centered in the space the page had. The root error page renders it
 * without a layout, so it brings the design system's styles itself.
 */
export default function ErrorPage({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  // A route's error page sits inside the providers, so it speaks the dashboard's
  // language. Only the root error page, which replaces them, needs the fallback.
  const context = useContext(I18nContext);
  const { t } = useTranslation("common", { i18n: context?.i18n ?? getFallbackI18n() });
  useEffect(() => { captureBrowserError(error); }, [error]);
  return (
    <main className="flex min-h-[50svh] flex-1 items-center justify-center bg-background p-6 text-foreground" data-slot="error-page" role="alert">
      <div className="flex max-w-sm flex-col items-center gap-4 text-center">
        <h1 className="type-title text-balance">{t("errors.unexpected")}</h1>
        <Button onClick={retry} type="button" variant="outline"><RotateCw aria-hidden="true" />{t("loading.retry")}</Button>
      </div>
    </main>
  );
}
