import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"

// The marketing site's client components ship in every visitor's first load.
// @lobbystack/shared's root re-exports the whole package, zod included, so
// they import its subpaths instead.
function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
  })
}

it("keeps the marketing site's client components off @lobbystack/shared's root", () => {
  const offenders = files(join(__dirname)).filter((path) => {
    const source = readFileSync(path, "utf8")
    return /^["']use client["']/.test(source) && /from ["']@lobbystack\/shared["']/.test(source.replace(/import type [^;]+;?/g, ""))
  })
  expect(offenders).toEqual([])
})
