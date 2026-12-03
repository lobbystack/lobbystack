import { installDomTranslationGuard } from "./src/lib/dom-translation-guard";

// Runs before React hydrates, so the guard is in place for the first render.
installDomTranslationGuard();
