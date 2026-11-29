/**
 * A URL slug made from a name: accents dropped, lowercase ASCII letters and
 * digits, each run of anything else turned into one hyphen, no hyphen at
 * either end, and at most maxLength characters. Returns "" when the name has
 * no letters or digits to use.
 *
 * One pass over the characters, so its time stays linear on any input, such
 * as a long run of hyphens or spaces.
 */
export function slugFromName(name: string, maxLength: number): string {
  const folded = name.normalize("NFKD").toLowerCase();
  let slug = "";
  let pendingHyphen = false;
  for (const character of folded) {
    const code = character.charCodeAt(0);
    // Combining marks left by NFKD, such as the accent of é.
    if (code >= 0x300 && code <= 0x36f) continue;
    const isLetterOrDigit = (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39);
    if (!isLetterOrDigit) {
      pendingHyphen = slug.length > 0;
      continue;
    }
    const next = pendingHyphen ? `-${character}` : character;
    if (slug.length + next.length > maxLength) break;
    slug += next;
    pendingHyphen = false;
  }
  return slug;
}
