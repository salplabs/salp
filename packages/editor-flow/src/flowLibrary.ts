export type FlowComponentCategory = 'navigation' | 'behavior' | 'components'

/** Map Bedrock's well-known component families to a predictable UI section. */
export function flowComponentCategory(name: string): FlowComponentCategory {
  const normalized = name.toLowerCase().replace(/^minecraft:/, '')
  if (normalized.startsWith('navigation.')) return 'navigation'
  if (normalized.startsWith('behavior.')) return 'behavior'
  return 'components'
}

export function flowComponentCategoryLabel(category: FlowComponentCategory): string {
  return `${category[0]!.toUpperCase()}${category.slice(1)}`
}
