import type { JsonEditorProperty } from '@salpland/protocol'
import { readableName } from '@salpland/json-source'
import type { EventSlot } from './actions'

const DEEPEST = 5

/** Whether the schema says that a value is the name of an event of this or another entity. */
const isEvent = ({ reference }: JsonEditorProperty) =>
  reference?.kind === 'entity' && reference.key === 'event'

const isDefinition = (property: JsonEditorProperty) =>
  property.properties.some(member => member.name === 'event' && isEvent(member))

/** All places in a component that can trigger an event, whether it has them yet or not. */
export function eventSlots(properties: readonly JsonEditorProperty[]): EventSlot[] {
  const slots: EventSlot[] = []
  const add = (property: JsonEditorProperty, path: readonly string[], title: string) => {
    if (isEvent(property)) slots.push({ path, title, isDefinition: false })
    else if (isDefinition(property)) slots.push({ path, title, isDefinition: true })
    else if (path.length < DEEPEST) {
      if (property.items) add(property.items, [...path, '*'], title)
      walk(property.properties, path, title)
    }
  }
  const walk = (members: readonly JsonEditorProperty[], path: readonly string[], title: string) => {
    for (const member of members) {
      if (member.deprecated || !member.name) continue
      const name = member.title || readableName(member.name)
      add(member, [...path, member.name], title ? `${title} › ${name}` : name)
    }
  }
  walk(properties, [], '')
  return slots
}
