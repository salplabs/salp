import { escapeRegExp } from '@salpland/json-source'
import { flowComponentCategory, flowComponentCategoryLabel } from '@salpland/editor-flow'

export interface PaletteItem {
  readonly id: string
  readonly label: string
  readonly detail?: string
  /** More that a search can find it by, in lower case. Any name that fits comes first. */
  readonly words?: string
  readonly icon: string
  /** The name of a component, which can be a favorite. */
  readonly component?: string
  run(): void
}

export interface PaletteSection {
  readonly id: string
  readonly label: string
  readonly items: readonly PaletteItem[]
}

/** Nobody reads further than this. Typing a letter finds the rest. */
const MOST_ITEMS = 40

/** Finds the start of a name before the start of a word, then any part, then an abbreviation. */
function score(text: string, needle: string, word: RegExp): number {
  const lower = text.toLowerCase()
  const short = lower.replace(/^minecraft:/, '')
  if (short.startsWith(needle) || lower.startsWith(needle)) return 4
  if (word.test(lower)) return 3
  if (lower.includes(needle)) return 2
  return needle.length > 1 && isAbbreviation(lower, needle) ? 1 : 0
}

/** Whether every letter goes on where the last one was, or starts another word: `bma` finds `behavior.melee_attack`. */
function isAbbreviation(text: string, needle: string): boolean {
  const from = (at: number, letter: number): boolean => {
    if (letter === needle.length) return true
    for (let next = at; next < text.length; next++) {
      const isStart = next === at || !/[a-z0-9]/.test(text[next - 1]!)
      if (isStart && text[next] === needle[letter] && from(next + 1, letter + 1)) return true
    }
    return false
  }
  return from(0, 0)
}

/** How good it is to be found by a description only, which says a lot about other things too. */
const BY_WORDS = 0.5
/** Descriptions have almost every pair of letters. */
const SHORTEST_WORD = 3

/**
 * The items that a query finds, best first, without sections that have none. What is `creation`
 * comes before items whose names do not fit, so that Enter still makes what somebody typed.
 */
export function searchPalette(
  sections: readonly PaletteSection[],
  query: string,
  creation?: PaletteSection
): PaletteSection[] {
  const needle = query.trim().toLowerCase()
  const word = new RegExp(`(^|[\\s:._/-])${escapeRegExp(needle)}`)
  const found: { section: PaletteSection; best: number }[] = []
  for (const section of sections) {
    let best = 0
    let { items } = section
    if (needle) {
      const ranked: { item: PaletteItem; rank: number }[] = []
      for (const item of items) {
        let rank = Math.max(
          score(item.label, needle, word),
          item.detail ? score(item.detail, needle, word) - 1 : 0
        )
        if (rank <= 0 && item.words && needle.length >= SHORTEST_WORD && word.test(item.words))
          rank = BY_WORDS
        if (rank > 0) ranked.push({ item, rank })
        best = Math.max(best, rank)
      }
      // Of equally good names, the shortest one has the least that nobody typed.
      ranked.sort((a, b) => b.rank - a.rank || a.item.label.length - b.item.label.length)
      items = ranked.map(({ item }) => item)
    }
    if (!items.length) continue
    const isCut = items.length > MOST_ITEMS
    found.push({
      best,
      section: {
        ...section,
        label: isCut ? `${section.label} (${MOST_ITEMS} of ${items.length})` : section.label,
        items: isCut ? items.slice(0, MOST_ITEMS) : items
      }
    })
  }
  // Enter takes the first item, so the section with the best one leads.
  if (creation) found.push({ section: creation, best: (BY_WORDS + 1) / 2 })
  if (needle) found.sort((a, b) => b.best - a.best)
  return found.map(({ section }) => section)
}

/** Components in their families, after those that somebody uses again and again. `where` they go. */
export function componentSections(
  items: readonly PaletteItem[],
  favorites: readonly string[],
  recent: readonly string[],
  where = ''
): PaletteSection[] {
  const byName = new Map(items.map(item => [item.component!, item]))
  const pick = (names: readonly string[]) => names.flatMap(name => byName.get(name) ?? [])
  const isKnown = new Set([...favorites, ...recent])
  const sections: PaletteSection[] = [
    { id: 'favorites', label: 'Favorites', items: pick(favorites) },
    {
      id: 'recent',
      label: 'Recent',
      items: pick(recent.filter(name => !favorites.includes(name)))
    }
  ]
  for (const category of ['components', 'behavior', 'navigation'] as const)
    sections.push({
      id: category,
      label: flowComponentCategoryLabel(category) + where,
      items: items.filter(
        ({ component }) =>
          !isKnown.has(component!) && flowComponentCategory(component!) === category
      )
    })
  return sections
}

const NAME = /^[\w.-]+(:[\w./-]+)?$/

/** A name that somebody typed, if it can be one. */
export const typedName = (query: string): string | null =>
  NAME.test(query.trim()) ? query.trim() : null
