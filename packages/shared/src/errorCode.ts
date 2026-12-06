/**
 * An error's string `code`, or its causes': a database error wrapped by the
 * query builder keeps its SQLSTATE on `cause`, and a refused request keeps
 * the API's code on the error itself.
 */
export function errorCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  for (let current: unknown = error; current && typeof current === "object" && !seen.has(current); current = (current as { cause?: unknown }).cause) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}
