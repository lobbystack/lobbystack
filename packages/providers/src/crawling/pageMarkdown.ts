/**
 * Drops script text a scraped page's markdown can still hold, such as a docs
 * site's inline theme script, its framework's page data, or a JSON blob, so
 * it isn't chunked and stored as knowledge. Code inside fenced blocks stays:
 * a docs page's examples are content.
 */
export function cleanPageMarkdown(markdown: string): string {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && (fence === null || marker.startsWith(fence))) {
      fence = fence === null ? marker : null;
      kept.push(line);
      continue;
    }
    if (fence !== null || !isScriptText(line)) kept.push(line);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// Framework page data and the inline scripts sites run before their page draws.
const SCRIPT_MARKERS = /self\.__next_[a-z]+\.push\(|__NEXT_DATA__|window\.__[A-Za-z_$]+\s*=|document\.documentElement\.(?:classList|setAttribute|style|dataset)|localStorage\.(?:getItem|setItem)\(|\bdataLayer\.push\(|\bgtag\(/;
const SCRIPT_START = /^(?:\(\s*function\b|!function\b|function\s*\w*\s*\(|\(\s*\(\s*\)\s*=>|\(\s*\(\s*\w+(?:\s*,\s*\w+)*\s*\)\s*=>|(?:var|let|const)\s+[\w$]+\s*=|try\s*\{|if\s*\()/;

function isScriptText(line: string): boolean {
  const text = line.trim();
  if (!text) return false;
  if (SCRIPT_MARKERS.test(text)) return true;
  const punctuation = (text.match(/[{};]/g) ?? []).length;
  // A statement or a function call, dense with braces and semicolons.
  if (SCRIPT_START.test(text) && punctuation >= 3 && punctuation / text.length > 0.02) return true;
  // A JSON object or array: many quoted keys, few words between them.
  if (text.length >= 80 && /^[[{]/.test(text) && (text.match(/"[^"\s]{1,40}"\s*:/g) ?? []).length >= 4) return true;
  // Minified code or data: a long run with hardly any spaces. Prose has about one in six.
  if (text.length >= 200 && (text.match(/\s/g) ?? []).length / text.length < 0.04) return true;
  return false;
}
