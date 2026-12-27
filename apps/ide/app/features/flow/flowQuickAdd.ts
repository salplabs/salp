import type { FlowEventResponseCatalogEntry, FlowNode, FlowPort } from '@salpland/editor-flow'
import { escapeRegExp } from '@salpland/json-source'

/**
 * What a quick-add palette may create. `connect` contexts come from a wire
 * dropped on empty canvas and only list items that can complete that wire.
 */
export type FlowQuickAddContext =
  | 'any'
  | 'response'
  | 'event-response'
  | 'filter'
  | 'event'
  | 'group'
  | 'component'

export type FlowQuickAddItem =
  | {
      id: string
      kind: 'component'
      label: string
      detail: string
      icon: string
      name: string
      value: unknown
    }
  | {
      id: string
      kind: 'event'
      label: string
      detail: string
      icon: string
      name: string
      existingId?: string
    }
  | {
      id: string
      kind: 'group'
      label: string
      detail: string
      icon: string
      name: string
      existingId?: string
    }
  | {
      id: string
      kind: 'response' | 'filter'
      label: string
      detail: string
      icon: string
      entry: FlowEventResponseCatalogEntry
    }

type FlowQuickAddSection = { id: string; label: string; items: FlowQuickAddItem[] }

export type FlowQuickAddSources = {
  components: ReadonlyArray<readonly [string, unknown]>
  builtInEvents: readonly string[]
  events: ReadonlyArray<Pick<FlowNode, 'id' | 'summary'>>
  groups: ReadonlyArray<{ id: string; name: string }>
  responses: readonly FlowEventResponseCatalogEntry[]
  filters: readonly FlowEventResponseCatalogEntry[]
}

const SECTION_LIMIT = 40

/** Rank prefix > word prefix > substring > abbreviation; 0 rejects. */
export function flowQuickAddScore(text: string, query: string): number {
  const needle = query.trim().toLowerCase()
  if (!needle) return 1
  const haystack = text.toLowerCase()
  const plain = haystack.replace(/^minecraft:/, '')
  if (plain.startsWith(needle) || haystack.startsWith(needle)) return 4
  if (new RegExp(`(^|[\\s:._/-])${escapeRegExp(needle)}`).test(haystack)) return 3
  if (haystack.includes(needle)) return 2
  let index = 0
  for (const character of haystack) {
    if (character === needle[index]) index++
    if (index === needle.length) return 1
  }
  return 0
}

function ranked(items: FlowQuickAddItem[], query: string): FlowQuickAddItem[] {
  return items
    .map(item => ({
      item,
      score: Math.max(
        flowQuickAddScore(item.label, query),
        flowQuickAddScore(item.detail, query) - 1
      )
    }))
    .filter(entry => entry.score > 0)
    .sort(
      (left, right) => right.score - left.score || left.item.label.localeCompare(right.item.label)
    )
    .slice(0, SECTION_LIMIT)
    .map(entry => entry.item)
}

function validName(query: string, pattern: RegExp): string | null {
  const name = query.trim()
  return name && pattern.test(name) ? name : null
}

const EVENT_NAME = /^[\w.-]+:[\w./-]+$|^[\w./-]+$/
const GROUP_NAME = /^[\w.:/-]+$/

export function flowQuickAddSections(
  sources: FlowQuickAddSources,
  query: string,
  context: FlowQuickAddContext
): FlowQuickAddSection[] {
  const sections: FlowQuickAddSection[] = []
  const include = (kind: FlowQuickAddContext) => context === 'any' || context === kind
  if (context !== 'component' && include('event')) {
    const existing = sources.events.flatMap(event =>
      event.summary
        ? [
            {
              id: `event:${event.id}`,
              kind: 'event' as const,
              label: event.summary,
              detail: 'Connect existing event',
              icon: 'i-lucide-zap',
              name: event.summary,
              existingId: event.id
            }
          ]
        : []
    )
    const known = new Set(sources.events.map(event => event.summary))
    const builtIn = sources.builtInEvents
      .filter(name => !known.has(name))
      .map(name => ({
        id: `built-in:${name}`,
        kind: 'event' as const,
        label: name,
        detail: 'Built-in event',
        icon: 'i-lucide-zap',
        name
      }))
    const items = ranked([...(context === 'event' ? existing : []), ...builtIn], query)
    const created = validName(query, EVENT_NAME)
    if (created && !known.has(created) && !items.some(item => item.label === created)) {
      // Existing matches stay first so Enter never shadows them with a new name.
      items.push({
        id: `create-event:${created}`,
        kind: 'event',
        label: created,
        detail: 'Create event',
        icon: 'i-lucide-plus',
        name: created
      })
    }
    if (items.length)
      sections.push({
        id: 'events',
        label: context === 'event' ? 'Trigger event' : 'Events',
        items
      })
  }
  if (include('group')) {
    const existing =
      context === 'group'
        ? sources.groups.map(group => ({
            id: `group:${group.id}`,
            kind: 'group' as const,
            label: group.name,
            detail: 'Existing component group',
            icon: 'i-lucide-folder',
            name: group.name,
            existingId: group.id
          }))
        : []
    const items = ranked(existing, query)
    const created = validName(query, GROUP_NAME)
    if (created && !sources.groups.some(group => group.name === created)) {
      items.push({
        id: `create-group:${created}`,
        kind: 'group',
        label: created,
        detail: 'Create component group',
        icon: 'i-lucide-folder-plus',
        name: created
      })
    }
    if (items.length) sections.push({ id: 'groups', label: 'Component groups', items })
  }
  if (include('response') || context === 'event-response') {
    const items = ranked(
      sources.responses.map(entry => ({
        id: `response:${entry.name}`,
        kind: 'response' as const,
        label: entry.label,
        detail: entry.name,
        icon: 'i-lucide-git-branch-plus',
        entry
      })),
      query
    )
    if (items.length) sections.push({ id: 'responses', label: 'Responses', items })
  }
  if (include('filter') || context === 'event-response') {
    const items = ranked(
      sources.filters.map(entry => ({
        id: `filter:${entry.description}`,
        kind: 'filter' as const,
        label: entry.label,
        detail: entry.description,
        icon: 'i-lucide-filter',
        entry
      })),
      query
    )
    if (items.length) sections.push({ id: 'filters', label: 'Filters', items })
  }
  if (context === 'any' || context === 'component') {
    const items = ranked(
      sources.components.map(([name, value]) => ({
        id: `component:${name}`,
        kind: 'component' as const,
        label: name.replace(/^minecraft:/, ''),
        detail: name,
        icon: 'i-lucide-box',
        name,
        value
      })),
      query
    )
    if (items.length) sections.push({ id: 'components', label: 'Components', items })
  }
  return sections
}

/** Which palette a wire dropped on empty canvas should open, if any. */
export function flowQuickAddContextForPort(
  node: FlowNode,
  port: FlowPort
): FlowQuickAddContext | null {
  if (port.direction !== 'output') return null
  if (port.connectionType === 'group-add' || port.connectionType === 'group-remove') return 'group'
  if (port.connectionType === 'event-trigger')
    return node.kind === 'filter' && port.ownerKind === 'event' ? null : 'event'
  if (port.connectionType !== 'response') return null
  if (port.kind === 'filter') return 'filter'
  if (node.kind === 'event') return 'event-response'
  return node.kind === 'sequence' ||
    node.kind === 'randomize' ||
    node.flowScopePointer !== undefined
    ? 'response'
    : null
}
