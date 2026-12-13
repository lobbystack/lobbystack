import { existsSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"

import { SUPPORTED_LOCALES } from "@/marketing/i18n/config"
import { dashboardShot } from "@/marketing/lib/screenshots"

const publicDirectory = join(__dirname, "../../../public")

it.each(SUPPORTED_LOCALES)("gives phones a smaller copy of the %s dashboard shot, and every copy exists", (locale) => {
  const shot = dashboardShot(locale)
  const files = shot.srcSet!.split(", ").map((entry) => entry.split(" ")[0]!)
  expect(shot.srcSet).toMatch(/-800\.webp 800w/)
  expect(shot.sizes).toContain("100vw")
  for (const file of [shot.src, ...files]) expect(existsSync(join(publicDirectory, file)), file).toBe(true)
})
