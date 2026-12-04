"use client";

import { useContext, useEffect } from "react";
import { I18nContext, useTranslation } from "react-i18next";
import { captureBrowserError } from "@/lib/browser-error-reporting";
import { getFallbackI18n } from "@/i18n";

export default function ErrorPage({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  // A route's error page sits inside the providers, so it speaks the dashboard's
  // language. Only the root error page, which replaces them, needs the fallback.
  const context = useContext(I18nContext);
  const { t } = useTranslation("common", { i18n: context?.i18n ?? getFallbackI18n() });
  useEffect(() => { captureBrowserError(error); }, [error]);
  return <main role="alert" className="p-8"><h1>{t("errors.unexpected")}</h1><button onClick={retry}>{t("loading.retry")}</button></main>;
}
