/**
 * Minecraft `.lang` files: `key=value` lines. A line starting with `#` is a
 * comment, and a tab followed by `#` starts a trailing comment. When a key
 * is defined twice the game uses the last definition.
 */

export type LangEntry = {
  key: string
  value: string
  /** Zero-based line index in the source. */
  line: number
}

const TRAILING_COMMENT = /\t#.*$/

const lines = (source: string) => source.replace(/^﻿/, '').split(/\r?\n/)

function entryOf(line: string, index: number): LangEntry | null {
  if (line.trimStart().startsWith('#')) return null
  const separator = line.indexOf('=')
  if (separator <= 0) return null
  const key = line.slice(0, separator).trim()
  if (!key) return null
  return {
    key,
    value: line
      .slice(separator + 1)
      .replace(TRAILING_COMMENT, '')
      .trim(),
    line: index
  }
}

/** Every definition in order, duplicates included. */
export function parseLangEntries(source: string | null | undefined): LangEntry[] {
  return lines(source ?? '').flatMap((line, index) => entryOf(line, index) ?? [])
}

/** Each key's value as the game reads it: the last definition wins. */
export function langValues(source: string | null | undefined): Map<string, string> {
  return new Map(parseLangEntries(source).map(entry => [entry.key, entry.value]))
}

/**
 * Set `entries` (`[key, text]`): a key the file defines gets the new text on
 * its last (effective) definition, keeping that line's trailing comment;
 * other keys are appended. Line endings follow the source, newlines in text
 * become spaces, and the result ends with a line ending.
 */
export function upsertLangEntries(
  source: string | null | undefined,
  entries: ReadonlyArray<readonly [string, string]>
): string {
  const text = source ?? ''
  const lineEnding = text.includes('\r\n') ? '\r\n' : '\n'
  const bom = text.startsWith('﻿') ? '﻿' : ''
  const values = new Map(entries.map(([key, value]) => [key, value.replace(/\r?\n/g, ' ')]))
  const result = text ? lines(text) : []
  if (result.at(-1) === '') result.pop()
  const last = new Map<string, number>()
  for (const entry of parseLangEntries(text)) last.set(entry.key, entry.line)
  for (const [key, value] of values) {
    const index = last.get(key)
    if (index === undefined) {
      result.push(`${key}=${value}`)
      continue
    }
    const comment = TRAILING_COMMENT.exec(result[index]!)?.[0] ?? ''
    result[index] = `${key}=${value}${comment}`
  }
  return `${bom}${result.join(lineEnding)}${lineEnding}`
}
