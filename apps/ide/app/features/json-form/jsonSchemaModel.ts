function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
/**
 * Groups the form will show expanded, derived from the value instead of
 * rendered rows, so all their schemas are requested in one parallel batch
 * rather than one nesting level per round trip.
 */
export function expandedGroupPointers(
  value: unknown,
  expansion: {
    expanded: readonly string[]
    collapsed: readonly string[]
  },
  expandDepth: number,
  limit = 64
): string[] {
  const expanded = new Set(expansion.expanded)
  const collapsed = new Set(expansion.collapsed)
  const pointers: string[] = []
  const visit = (node: unknown, pointer: string, depth: number) => {
    if (pointers.length >= limit) return
    const children = Array.isArray(node)
      ? node.map((child, index) => [String(index), child] as const)
      : isRecord(node)
        ? Object.entries(node)
        : []
    for (const [key, child] of children) {
      if (!child || typeof child !== 'object') continue
      const childPointer = `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`
      const open =
        expanded.has(childPointer) || (!collapsed.has(childPointer) && depth < expandDepth)
      if (!open) continue
      if (isRecord(child)) pointers.push(childPointer)
      visit(child, childPointer, depth + 1)
    }
  }
  visit(value, '', 0)
  return pointers
}
/** Transformer comments do not change the JSON shape or conditional schemas. */
export function jsonVisualSchemaSource(source: string): string {
  const text = source.trimStart()
  if (!text.startsWith('/*')) return text
  const end = text.indexOf('*/', 2)
  return end < 0 ? text : text.slice(end + 2).trimStart()
}
