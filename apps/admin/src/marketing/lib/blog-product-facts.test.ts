import { readdirSync, readFileSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

// Blog posts restate LobbyStack's plan and transfer facts in prose. These
// guards catch claims that drifted from the product:
// - Direct Free (free_cloud in packages/shared/src/billing.ts) has 15 browser
//   test minutes and 50 website chats a month with no phone number, not the
//   retired 30 voice minutes / 14-day trial phone number offer.
// - Partner Free tier's 30 minutes are a monthly pool.
// - Transfers go to the transfer number, or to the phone of an employee the
//   caller asks for by name (transferCall in packages/agent-core/src/tools.ts).
// The scans walk each line with indexOf so a long line can't slow them down.

const contentRoot = fileURLToPath(new URL("../../../content", import.meta.url))

const markdownFiles = (directory: string): string[] =>
  readdirSync(directory).flatMap((entry) => {
    const path = `${directory}/${entry}`
    if (statSync(path).isDirectory()) return markdownFiles(path)
    return entry.endsWith(".md") || entry.endsWith(".txt") ? [path] : []
  })

const MINUTE_WORDS = ["minute", "minuto", "minuta"]
const SKIPPED_BEFORE_MINUTES = ["voice ", "browser voice "]
const FOURTEEN_DAYS = ["14 day", "14-day", "14 jours", "14 días", "14 dana"]
const MONTH_WORDS = [
  "a month", "per month", "each month", "every month", "monthly", "/month",
  "par mois", "chaque mois", "mensuel",
  "al mes", "por mes", "cada mes", "mensual",
  "mesečn", "svakog meseca", "po mesecu",
]

const isDigit = (char: string | undefined) => char !== undefined && char >= "0" && char <= "9"

// How far after "30 minutes" the month word may sit, as in "30 voice minutes and 50 chats a month".
const MONTH_WORD_REACH = 30

/** Where each "30 minutes" (in any blog language) ends, skipping "130 minutes" and "$30". */
function thirtyMinuteEnds(lower: string): number[] {
  const ends: number[] = []
  for (let at = lower.indexOf("30 "); at !== -1; at = lower.indexOf("30 ", at + 1)) {
    const before = lower[at - 1]
    if (isDigit(before) || before === "$" || before === "." || before === ",") continue
    let rest = at + 3
    for (const skipped of SKIPPED_BEFORE_MINUTES) {
      if (lower.startsWith(skipped, rest)) {
        rest += skipped.length
        break
      }
    }
    const word = MINUTE_WORDS.find((candidate) => lower.startsWith(candidate, rest))
    if (word) ends.push(rest + word.length)
  }
  return ends
}

const includesAny = (text: string, words: readonly string[]) => {
  const lower = text.toLowerCase()
  return words.some((word) => lower.includes(word))
}

const LONGEST_MONTH_WORD = Math.max(...MONTH_WORDS.map((word) => word.length))

/**
 * The text a month word may sit in after "30 minutes": a few characters past
 * MONTH_WORD_REACH, cut at the end of the sentence. Each scan reads this
 * window only, never the rest of the line.
 */
function monthWindow(lower: string, end: number): string {
  const window = lower.slice(end, end + MONTH_WORD_REACH + LONGEST_MONTH_WORD)
  const sentenceEnd = window.indexOf(". ")
  return sentenceEnd === -1 ? window : window.slice(0, sentenceEnd)
}

const monthWordFollows = (lower: string, end: number) => {
  const window = monthWindow(lower, end)
  return MONTH_WORDS.some((word) => {
    const at = window.indexOf(word)
    return at !== -1 && at <= MONTH_WORD_REACH
  })
}

/** True when every "30 minutes" in the text is followed closely by a month word. */
function minutesSayMonth(text: string): boolean {
  const lower = text.toLowerCase()
  return thirtyMinuteEnds(lower).every((end) => monthWordFollows(lower, end))
}

/** In a table row, a cell's 30 minutes count as a month's when the cell or its column header says so. */
function tableRowSaysMonth(row: string, header: string): boolean {
  const headers = header.split("|")
  return row.split("|").every((cell, index) => minutesSayMonth(cell) || includesAny(headers[index] ?? "", MONTH_WORDS))
}

/** A vendor row links the vendor in its first cell; those rows hold other companies' plans. */
const isVendorRow = (row: string) => (row.split("|")[1] ?? "").includes("](http")

/** Lines that pair Free's 30 minutes with the 14-day trial without saying the minutes are a month's. */
function freeMinutesWithoutMonth(source: string): string[] {
  const found: string[] = []
  let tableHeader = ""
  let previous = ""
  for (const line of source.split("\n")) {
    const inTable = line.startsWith("|")
    if (inTable && !previous.startsWith("|")) tableHeader = line
    if (!inTable) tableHeader = ""
    previous = line
    if (!includesAny(line, FOURTEEN_DAYS) || thirtyMinuteEnds(line.toLowerCase()).length === 0) continue
    if (inTable && line !== tableHeader) {
      if (isVendorRow(line) || tableRowSaysMonth(line, tableHeader)) continue
    } else if (minutesSayMonth(line)) {
      continue
    }
    found.push(line)
  }
  return found
}

// "One number" in each blog language, and the words for a transfer.
const ONE_NUMBER = [
  "one number", "one transfer number", "one on-call number", "single number",
  "un seul numéro", "le seul numéro", "le même numéro",
  "un solo número", "único número", "mismo número",
  "jedan broj", "jedan dežurni broj", "isti broj",
]
const TRANSFER_WORDS = ["transfer", "transfér", "transfèr", "transfier", "preusmer", "prebac"]

// Sentences about other companies' transfers, which stay as their sources say.
const OTHER_COMPANY_MARKERS = ["ai-receptionist.com essential"]

/** Sentences and table cells, split with indexOf-based splits only. */
const segments = (line: string) => line.split("|").flatMap((cell) => cell.split(". "))

const isLetter = (char: string | undefined) => char !== undefined && char.toLowerCase() !== char.toUpperCase()

/** True when a phrase starts a word, so "phone number" doesn't count as "one number". */
function includesWordAny(text: string, phrases: readonly string[]): boolean {
  const lower = text.toLowerCase()
  return phrases.some((phrase) => {
    for (let at = lower.indexOf(phrase); at !== -1; at = lower.indexOf(phrase, at + 1)) {
      if (!isLetter(lower[at - 1])) return true
    }
    return false
  })
}

/** Lines with a sentence or table cell that says calls transfer to one number. Headings name other companies' setups. */
function oneNumberTransferClaims(source: string): string[] {
  return source.split("\n").filter((line) => {
    if (line.startsWith("#")) return false
    return segments(line).some((segment) =>
      includesWordAny(segment, ONE_NUMBER) && includesAny(segment, TRANSFER_WORDS) && !includesAny(segment, OTHER_COMPANY_MARKERS)
    )
  })
}

const STALE_DIRECT_FREE_PHRASES = [
  "30 voice minutes",
  "30 minutes vocales",
  "30 minutos de voz",
  "30 minuta razgovora",
  "phone number free for 14 days",
  "numéro de téléphone gratuit pendant 14 jours",
  "número de teléfono gratis durante 14 días",
  "broj telefona besplatno 14 dana",
]

function staleDirectFreeClaims(source: string): string[] {
  return source.split("\n").filter((line) => {
    if (line.startsWith("|") && isVendorRow(line)) return false
    return includesAny(line, STALE_DIRECT_FREE_PHRASES)
  })
}

describe("blog product facts", () => {
  const files = markdownFiles(contentRoot)
  const blogFiles = files.filter((path) => path.startsWith(`${contentRoot}/blog/`))

  it("doesn't repeat the retired direct Free plan offer in blog posts", () => {
    const offenders = blogFiles.flatMap((path) =>
      staleDirectFreeClaims(readFileSync(path, "utf8")).map((line) => `${path.slice(contentRoot.length + 1)}: ${line.slice(0, 160)}`)
    )
    expect(offenders).toEqual([])
  })

  it("says Free's 30 voice minutes are a month's", () => {
    const offenders = files.flatMap((path) =>
      freeMinutesWithoutMonth(readFileSync(path, "utf8")).map((line) => `${path.slice(contentRoot.length + 1)}: ${line.slice(0, 160)}`)
    )
    expect(offenders).toEqual([])
  })

  it("doesn't say LobbyStack transfers every call to one number", () => {
    const offenders = files.flatMap((path) =>
      oneNumberTransferClaims(readFileSync(path, "utf8")).map((line) => `${path.slice(contentRoot.length + 1)}: ${line.slice(0, 160)}`)
    )
    expect(offenders).toEqual([])
  })

  it("flags a Free line without a month word in every language", () => {
    expect(freeMinutesWithoutMonth("Free gives you 30 voice minutes and a number free for 14 days.")).toHaveLength(1)
    expect(freeMinutesWithoutMonth("Le forfait inclut 30 minutes vocales et un numéro gratuit pendant 14 jours.")).toHaveLength(1)
    expect(freeMinutesWithoutMonth("El plan incluye 30 minutos de voz y un número gratis durante 14 días.")).toHaveLength(1)
    expect(freeMinutesWithoutMonth("Paket daje 30 minuta razgovora i broj besplatno 14 dana.")).toHaveLength(1)
    expect(freeMinutesWithoutMonth("Free gives you 30 voice minutes a month and a number free for 14 days.")).toEqual([])
    expect(freeMinutesWithoutMonth("Paket daje 30 minuta razgovora mesečno i broj besplatno 14 dana.")).toEqual([])
    expect(freeMinutesWithoutMonth("Another plan covers 25 calls a month. Free offers 30 voice minutes and a number for 14 days.")).toHaveLength(1)
    expect(freeMinutesWithoutMonth("$30 for 150 minutes, then a 14-day trial.")).toEqual([])
    expect(freeMinutesWithoutMonth("| Vendor | Trial | Allowance |\n| --- | --- | --- |\n| [Other](https://example.com) | 14 days | Up to 30 minutes |")).toEqual([])
    expect(freeMinutesWithoutMonth("| Tier | Pool each month | Numbers |\n| --- | --- | --- |\n| Free | 30 minutes | One 14-day trial number |")).toEqual([])
    expect(freeMinutesWithoutMonth("| Tier | Monthly price | Pool | Numbers |\n| --- | --- | --- | --- |\n| Free | $0 | 30 minutes | One 14-day trial number |")).toHaveLength(1)
  })

  it("flags one-number transfer claims", () => {
    expect(oneNumberTransferClaims("- Transfers go to one number, with no briefing.")).toHaveLength(1)
    expect(oneNumberTransferClaims("| Transfers | Warm | Blind transfer to one number |")).toHaveLength(1)
    expect(oneNumberTransferClaims("Les transferts vont vers un seul numéro.")).toHaveLength(1)
    expect(oneNumberTransferClaims("Las transferencias van a un solo número.")).toHaveLength(1)
    expect(oneNumberTransferClaims("Preusmerenja idu na jedan broj.")).toHaveLength(1)
    expect(oneNumberTransferClaims("Transfers go to your transfer number, or to an employee the caller asks for by name.")).toEqual([])
    expect(oneNumberTransferClaims("Connect a phone number, then decide how calls transfer.")).toEqual([])
    expect(oneNumberTransferClaims("Most services send urgent calls to one escalation number. LobbyStack transfers them to your number.")).toEqual([])
  })

  it("scans a long line quickly", () => {
    const line = `${"30 30 minutes ".repeat(20_000)}14 days`
    const started = performance.now()
    freeMinutesWithoutMonth(line)
    oneNumberTransferClaims(line)
    expect(performance.now() - started).toBeLessThan(500)
  })

  it("looks for the month word only near the minutes, in the same sentence", () => {
    expect(freeMinutesWithoutMonth("Free gives you 30 voice minutes. Pro costs $100 a month, and the number is free for 14 days.")).toHaveLength(1)
    expect(freeMinutesWithoutMonth("Free gives you 30 voice minutes and a number free for 14 days, and later on this same line Pro costs $100 a month.")).toHaveLength(1)
  })

  it("scans a long line of monthly minutes quickly", () => {
    const line = `${"30 minuta mesečno ".repeat(10_000)}14 dana`
    const started = performance.now()
    expect(freeMinutesWithoutMonth(line)).toEqual([])
    expect(performance.now() - started).toBeLessThan(500)
  })
})
