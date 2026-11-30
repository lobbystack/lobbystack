import type { Options } from "./command";

function booleanWord(text: string): boolean | undefined {
  const lower = text.toLowerCase();
  return lower === "true" ? true : lower === "false" ? false : undefined;
}

/**
 * Rewrites a yes-or-no flag's written value into the form parseArgs reads:
 * --active false and --active=false become --no-active, and --active true and
 * --active=true become --active. Only the command's own boolean flags take a
 * value, and only true or false in any case; anything else is left for
 * parseArgs to read or refuse, as before.
 *
 * A true or false after a flag stays an argument when the command would
 * otherwise be short of the `needed` arguments it takes, so a positional
 * that happens to be "true" is never swallowed. Extra ones, and any after
 * --, are left alone.
 */
export function booleanValues(args: readonly string[], options: Options, booleans: Options, needed = 0): string[] {
  const out: (string | null)[] = [];
  const pending: { flag: number; value: number; name: string; on: boolean }[] = [];
  const shortStrings = new Set(Object.values(options).filter((option) => option.type === "string" && option.short).map((option) => `-${option.short}`));
  let positionals = 0;
  let ended = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (ended || arg === "-" || !arg.startsWith("-")) {
      out.push(arg);
      positionals += 1;
      continue;
    }
    out.push(arg);
    if (arg === "--") {
      ended = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      // A short string option such as -p takes the next word as its value.
      if (shortStrings.has(arg) && index + 1 < args.length) out.push(args[++index]!);
      continue;
    }
    const equals = arg.indexOf("=");
    const name = arg.slice(2, equals === -1 ? undefined : equals);
    if (options[name]?.type === "string") {
      if (equals === -1 && index + 1 < args.length) out.push(args[++index]!);
      continue;
    }
    if (booleans[name]?.type !== "boolean") continue;
    if (equals !== -1) {
      const on = booleanWord(arg.slice(equals + 1));
      if (on !== undefined) out[out.length - 1] = on ? `--${name}` : `--no-${name}`;
      continue;
    }
    const next = args[index + 1];
    const on = next === undefined ? undefined : booleanWord(next);
    if (on === undefined) continue;
    pending.push({ flag: out.length - 1, value: out.length, name, on });
    out.push(next!);
    index += 1;
  }
  // The first true or false words fill the arguments the command would miss without them.
  const missing = Math.max(needed - positionals, 0);
  for (const value of pending.slice(missing)) {
    out[value.flag] = value.on ? `--${value.name}` : `--no-${value.name}`;
    out[value.value] = null;
  }
  return out.filter((arg): arg is string => arg !== null);
}
