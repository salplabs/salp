export type FlowComponentCategory = 'navigation' | 'behavior' | 'components'

type FlowComponentLibraryEntry = [name: string, value: unknown]

type FlowComponentLibraryGroup = {
  id: FlowComponentCategory
  label: string
  entries: FlowComponentLibraryEntry[]
}

const CATEGORY_ORDER: FlowComponentCategory[] = ['navigation', 'behavior', 'components']

/** Map Bedrock's well-known component families to a predictable UI section. */
export function flowComponentCategory(name: string): FlowComponentCategory {
  const normalized = name.toLowerCase().replace(/^minecraft:/, '')
  if (normalized.startsWith('navigation.')) return 'navigation'
  if (normalized.startsWith('behavior.')) return 'behavior'
  return 'components'
}

export function flowComponentCategoryLabel(category: FlowComponentCategory): string {
  return category === 'components'
    ? 'Components'
    : `${category[0]!.toUpperCase()}${category.slice(1)}`
}

/** Match normal substrings and abbreviated subsequences such as `brs`. */
export function flowLibraryMatch(text: string, query: string): boolean {
  const normalizedText = text.toLowerCase()
  const normalizedQuery = query.trim().toLowerCase()
  if (!normalizedQuery) return true
  if (normalizedText.includes(normalizedQuery)) return true
  let queryIndex = 0
  for (const character of normalizedText) {
    if (character === normalizedQuery[queryIndex]) queryIndex++
    if (queryIndex === normalizedQuery.length) return true
  }
  return false
}

export function groupFlowComponents(
  entries: readonly FlowComponentLibraryEntry[]
): FlowComponentLibraryGroup[] {
  const groups = new Map<FlowComponentCategory, FlowComponentLibraryEntry[]>()
  for (const entry of entries) {
    const category = flowComponentCategory(entry[0])
    groups.set(category, [...(groups.get(category) ?? []), entry])
  }
  return CATEGORY_ORDER.filter(category => groups.has(category)).map(category => ({
    id: category,
    label: flowComponentCategoryLabel(category),
    entries: groups.get(category)!.sort(([a], [b]) => a.localeCompare(b))
  }))
}
