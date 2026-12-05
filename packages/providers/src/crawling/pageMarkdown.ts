/**
 * Drops script text a scraped page's markdown can still hold, such as a docs
 * site's inline theme script, its framework's page data, its head tags, or a
 * JSON blob, so it isn't chunked and stored as knowledge, and the link to
 * skip to the page's content. A heading that links to itself keeps its text.
 * Code inside fenced blocks stays: a docs page's examples are content.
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
    if (fence !== null) kept.push(line);
    else if (!isScriptText(line) && !isTagText(line) && !SKIP_LINK.test(line.trim())) kept.push(line.replace(LINKED_HEADING, "$1 $2"));
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// A heading that links to itself, as docs sites write their anchors: "## [Navigate to header: Billing](…#billing) Billing" reads "## Billing".
const LINKED_HEADING = /^(#{1,6}) \[(?:Navigate to header: )?([^\]\n]{1,200})\]\([^)\s]*\) \2\s*$/;
// The link a page puts first for keyboard users.
const SKIP_LINK = /^\[Skip to (?:main )?content\]\([^)\s]*\)$/i;
// Where an HTML tag opens and closes, written plainly or escaped inside a script's string.
const TAG_OPEN = /<|\\*u003c|&lt;/gi;
const TAG_CLOSE = />|\\*u003e|&gt;/i;
const TAG_NAME = /^\/?[a-z]/i;
// The most characters one tag takes, its attributes included.
const TAG_LENGTH = 500;

/**
 * A run of HTML tags left as text, such as a docs site's head tags escaped
 * in its page data: three or more tags that take up most of the line. Each
 * tag's end is looked for within TAG_LENGTH characters of its start, so the
 * line is read once.
 */
function isTagText(line: string): boolean {
  const text = line.trim();
  if (text.length < 80) return false;
  let tags = 0;
  let tagCharacters = 0;
  TAG_OPEN.lastIndex = 0;
  for (let open = TAG_OPEN.exec(text); open; open = TAG_OPEN.exec(text)) {
    const nameAt = open.index + open[0].length;
    if (!TAG_NAME.test(text.slice(nameAt, nameAt + 2))) continue;
    const close = TAG_CLOSE.exec(text.slice(nameAt, nameAt + TAG_LENGTH));
    if (!close) continue;
    const end = nameAt + close.index + close[0].length;
    tags += 1;
    tagCharacters += end - open.index;
    TAG_OPEN.lastIndex = end;
  }
  return tags >= 3 && tagCharacters > text.length * 0.7;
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
