import { FRAME, isRight, kindOf, leftPin, NONE, rightPin } from '@salpland/catena/graph'
import {
  DEFAULTS,
  EVENT,
  EVENT_IN,
  FIRE,
  flowComponentCategoryLabel,
  GROUP,
  GROUP_IN,
  REMOVE_LINK,
  RESPOND,
  type EventSlot,
  type Point,
  type Question
} from '@salpland/editor-flow'
import { shortKey } from './flowNames'
import type { FlowPane } from './flowPane'
import {
  componentSections,
  searchPalette,
  typedName,
  type PaletteItem,
  type PaletteSection
} from './flowPalette'

const EVENT_ICON = 'zap'
const GROUP_ICON = 'folder'
const COMPONENT_ICON = 'box'
const CARD_ICONS = [
  COMPONENT_ICON,
  COMPONENT_ICON,
  GROUP_ICON,
  EVENT_ICON,
  'list-ordered',
  'circle-help'
]

/**
 * What can be added on the canvas, or connected to a pin. Everything a wire could reach comes
 * first, so the list also connects cards that are far away, and without a mouse. A pin of a frame
 * also offers what can go into that frame.
 */
export function addPalette(
  pane: FlowPane,
  pin: number,
  place: Point,
  query: string
): PaletteSection[] {
  const { graph } = pane.flow
  const types = pin === NONE ? ~0 : pane.legalTypes(pin)
  const isOut = pin !== NONE && isRight(pin)
  if (pin !== NONE && !isOut && !pane.actions.canTarget(pin)) return []
  const wantsEvent = pin === NONE || (isOut ? (types >> EVENT_IN) & 1 : (types >> RESPOND) & 1)
  const wantsGroup = pin === NONE || (isOut && (types >> GROUP_IN) & 1)
  const sections: PaletteSection[] = []
  if (pin !== NONE) sections.push(...targets(pane, pin))
  const row = pane.blockRow(pin)
  if (row !== NONE) sections.push(...responses(pane, row))
  const made: PaletteItem[] = []
  const name = typedName(query)
  // A pin that only removes groups makes a wire that does so by itself.
  const isRemoving = isOut && graph.pinType(pin) === REMOVE_LINK
  if (wantsEvent)
    made.push({
      id: 'new-event',
      label: name ? `New event ${name}` : 'New event',
      icon: EVENT_ICON,
      run: () => pane.addNamed('events', name, place, pin)
    })
  if (wantsGroup)
    made.push({
      id: 'new-group',
      label: name ? `New component group ${name}` : 'New component group',
      icon: 'folder-plus',
      run: () => pane.addNamed('component_groups', name, place, pin, isRemoving)
    })
  if (wantsEvent && pin === NONE) {
    const known = new Set(pane.names(EVENT))
    const events = pane.catalogs.catalog.value.events.filter(event => !known.has(event))
    sections.push({
      id: 'built-in',
      label: 'Events of the game',
      items: events.map(event => ({
        id: `event ${event}`,
        label: event,
        detail: 'Built-in event',
        icon: EVENT_ICON,
        run: () => pane.addNamed('events', event, place)
      }))
    })
  }
  const owner = pin === NONE ? NONE : graph.nodeOfRow(pin >> 1)
  const frame = owner !== NONE && graph.hasFlag(owner, FRAME) ? owner : NONE
  if (pin === NONE || frame !== NONE) sections.push(...components(pane, frame, place))
  else if (!isOut && graph.pinType(pin) === EVENT_IN) {
    const event = pane.title(owner)
    const question: Question = { kind: 'component', node: pane.frameFor(place), event }
    sections.push(newTriggers(pane, question, 'New trigger'))
  }
  // Making something new is the first thing on an empty canvas, and the last thing after a search.
  const creation: PaletteSection = { id: 'new', label: 'New', items: made }
  const canCreate = made.length > 0 && (!query.trim() || !!name)
  if (!canCreate) return searchPalette(sections, query)
  return query.trim()
    ? searchPalette(sections, query, creation)
    : [creation, ...searchPalette(sections, query)]
}

/** Every component that a frame does not have yet. */
export const componentPalette = (
  pane: FlowPane,
  frame: number,
  place: Point,
  query: string
): PaletteSection[] => searchPalette(components(pane, frame, place), query)

/** What an event does not do yet, and then every event and group that it could be connected to. */
export function eventPalette(pane: FlowPane, event: number, query: string): PaletteSection[] {
  const { flow } = pane
  const row = flow.graph.firstRow[event]!
  const block = flow.entryOf(event)
  const added = responses(pane, row, name => flow.tape.named(block, name) === NONE)
  return searchPalette([...added, ...targets(pane, rightPin(row))], query)
}

/** All components: for a frame, those it does not have yet, or else for the place they go to. */
function components(pane: FlowPane, frame: number, place: Point): PaletteSection[] {
  const { flow, catalogs, state } = pane
  const { slots, components: known } = catalogs.catalog.value
  const container = frame === NONE ? NONE : flow.entryOf(frame)
  const items: PaletteItem[] = []
  for (const { name, value, words } of known) {
    if (container !== NONE && flow.tape.named(container, name) !== NONE) continue
    items.push({
      id: `component ${name}`,
      label: pane.naming.component(name),
      detail: detailOf(pane, name, slots?.has(name) ? 'Can trigger events' : ''),
      words,
      icon: COMPONENT_ICON,
      component: name,
      run: () => pane.addComponent(name, value, place, frame)
    })
  }
  const { favorites, recent } = state.value
  const isGroup = frame !== NONE && kindOf(flow.graph.look[frame * 2]!) !== DEFAULTS
  return componentSections(items, favorites, recent, isGroup ? ` in ${pane.title(frame)}` : '')
}

/** The key of a component, unless it is called that already, and more about it. */
const detailOf = (pane: FlowPane, component: string, more = ''): string | undefined =>
  [pane.state.value.showsKeys ? '' : shortKey(component), more].filter(Boolean).join(' · ') ||
  undefined

/** The components that are not there yet and could trigger an event, once for each way to do so. */
function newTriggers(pane: FlowPane, question: Question, label: string): PaletteSection {
  const { flow, catalogs } = pane
  const { slots: known, components: all } = catalogs.catalog.value
  const items: PaletteItem[] = []
  const section = { id: 'triggers', label, items }
  if (!pane.actions.canAddTrigger(question.node)) return section
  const container = flow.containerOf(question.node)
  for (const { name, value, words } of all) {
    const slots = known?.get(name)
    if (!slots || (container !== NONE && flow.tape.named(container, name) !== NONE)) continue
    for (const slot of slots)
      items.push({
        id: `${name} ${slot.path.join('/')}`,
        label: slotName(pane.naming.component(name), slot, slots.length === 1),
        detail: detailOf(pane, name),
        // All of them trigger events, which hardly any name says.
        words: `event ${words ?? ''}`,
        icon: 'plus',
        run: () => pane.addTrigger(question, name, slot, value)
      })
  }
  return section
}

/** All cards that a wire from a pin could go to. */
function targets(pane: FlowPane, pin: number): PaletteSection[] {
  const { flow } = pane
  const { graph } = flow
  const types = pane.legalTypes(pin)
  const events: PaletteItem[] = []
  const added: PaletteItem[] = []
  const removed: PaletteItem[] = []
  const isOut = isRight(pin)
  const canRemove = isOut && [RESPOND, FIRE].includes(graph.pinType(pin))
  for (let at = 0; at < graph.nodeCount; at++) {
    const node = graph.order[at]!
    const first = graph.firstRow[node]!
    const { [node]: rows } = graph.rowCount
    // Wires go to the header, and come from everywhere.
    for (let row = first; row < first + (isOut ? 1 : rows!); row++) {
      const other = isOut ? leftPin(row) : rightPin(row)
      const type = graph.pinType(other)
      if (!type || !((types >> type) & 1)) continue
      if (!(isOut ? pane.canConnect(pin, other) : pane.canConnect(other, pin))) continue
      const isGroup = isOut && type === GROUP_IN
      const owner = isOut ? NONE : graph.parent[node]!
      const label = flow.label(first)
      const part = row === first ? '' : flow.label(row)
      const item = (removes: boolean): PaletteItem => ({
        id: `${other}${removes ? ' removes' : ''}`,
        label,
        detail: [owner === NONE ? '' : pane.title(owner), part].filter(Boolean).join(' › '),
        words: pane.wordsOf(node),
        icon: CARD_ICONS[kindOf(graph.look[node * 2]!)]!,
        run: () =>
          isOut ? pane.connectPins(pin, other, removes) : pane.connectPins(other, pin, removes)
      })
      if (!isGroup) events.push(item(false))
      else {
        added.push(item(false))
        if (canRemove) removed.push(item(true))
      }
    }
  }
  return [
    { id: 'events', label: isOut ? 'Trigger event' : 'Connect from', items: events },
    {
      id: 'groups',
      label: isOut && graph.pinType(pin) === REMOVE_LINK ? 'Remove group' : 'Add group',
      items: added
    },
    { id: 'removed', label: 'Remove group', items: removed }
  ]
}

/** What an event or a step can do besides triggering events and changing groups. */
function responses(
  pane: FlowPane,
  row: number,
  isFree: (name: string) => boolean = () => true
): PaletteSection[] {
  const { catalog } = pane.catalogs
  const name = pane.title(pane.flow.graph.nodeOfRow(row))
  return [
    {
      id: 'responses',
      label: `Do in ${name}`,
      items: catalog.value.responses
        .filter(entry => entry.name !== 'filters' && entry.name !== 'trigger' && isFree(entry.name))
        .map(entry => ({
          id: `response ${entry.name}`,
          label: entry.label,
          detail: entry.name,
          icon: 'git-branch-plus',
          run: () => pane.addResponse(row, entry.name, entry.value)
        }))
    },
    {
      id: 'filters',
      label: 'Only if',
      items: catalog.value.filters
        .filter(entry => isFree(entry.name))
        .map(entry => ({
          id: `filter ${entry.description}`,
          label: entry.label,
          detail: entry.description,
          icon: 'filter',
          run: () => pane.addResponse(row, entry.name, entry.value)
        }))
    },
    {
      id: 'drafts',
      label: 'Unused drafts',
      items: pane.unplaced
        .filter(draft => isFree(draft.name))
        .map(draft => ({
          id: `draft ${draft.id}`,
          label: draft.label,
          detail: draft.name,
          icon: 'archive',
          run: () => pane.placeDraft(row, draft)
        }))
    }
  ]
}

/** All cards by their names, and the nodes of those that a query finds. */
export function findPalette(
  pane: FlowPane,
  query: string
): { sections: PaletteSection[]; nodes: number[] } {
  const { flow } = pane
  const { graph } = flow
  const items = new Map<number, (PaletteItem & { node: number })[]>()
  for (let at = 0; at < graph.nodeCount; at++) {
    const node = graph.order[at]!
    const kind = kindOf(graph.look[node * 2]!)
    const parent = graph.parent[node]!
    const first = graph.firstRow[node]!
    const list = items.get(kind) ?? []
    items.set(kind, list)
    list.push({
      id: `${node}`,
      node,
      label: flow.label(first),
      detail: parent === NONE ? flow.detail(first) : pane.title(parent),
      words: pane.wordsOf(node),
      icon: CARD_ICONS[kind]!,
      run: () => pane.show(node)
    })
  }
  const labels = [
    'Default components',
    'Components',
    'Component groups',
    'Events',
    'Steps',
    'Not defined here'
  ]
  const sections = searchPalette(
    [EVENT, GROUP, 1, 4, 5, 0].map(kind => ({
      id: `${kind}`,
      label: labels[kind]!,
      items: items.get(kind) ?? []
    })),
    query
  )
  const nodes = sections.flatMap(({ items: found }) => found.map(item => Number(item.id)))
  return { sections, nodes }
}

/** Some components are nothing but an event, so their name says it all. */
const slotName = (component: string, { title, isDefinition, path }: EventSlot, isOnly: boolean) =>
  isOnly && !isDefinition && path.length === 1 ? component : `${component}: ${title}`

/** What could trigger an event: slots of the components there are, and then of new ones. */
export function questionPalette(
  pane: FlowPane,
  question: Question,
  answers: readonly { component: number; slot: EventSlot }[],
  query: string
): PaletteSection[] {
  const { actions } = pane
  const sections: PaletteSection[] = [
    {
      id: 'slots',
      label: question.kind === 'slot' ? 'When' : 'Components here',
      items: answers.map(({ component, slot }) => ({
        id: `${component} ${slot.path.join('/')}`,
        label:
          question.kind === 'slot'
            ? slot.title
            : slotName(
                pane.title(component),
                slot,
                answers.filter(other => other.component === component).length === 1
              ),
        words: pane.wordsOf(component),
        detail: actions.isSlotUsed(component, slot) ? 'replaces another event' : undefined,
        icon: COMPONENT_ICON,
        run: () => pane.answer(question, component, slot)
      }))
    }
  ]
  if (question.kind === 'component')
    sections.push(newTriggers(pane, question, `New ${flowComponentCategoryLabel('components')}`))
  return searchPalette(sections, query)
}
