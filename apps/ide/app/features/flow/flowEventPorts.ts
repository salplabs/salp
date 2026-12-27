import type { JsonEditorModel, JsonEditorProperty } from '@salpland/ide-runtime/protocol'
import { escapePointerSegment, lastPointerSegmentOf } from '@salpland/json-source'
import type { FlowEventPortDefinition } from '@salpland/editor-flow'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** A value the schema declares as an entity event identifier (`x-salp-reference`). */
function isEventReference(property: JsonEditorProperty): boolean {
  return property.reference?.kind === 'entity' && property.reference.key === 'event'
}

/**
 * Event responses are either an event identifier themselves or an event
 * definition object (`{ event, target, filters }`) whose `event` field is one.
 */
function isEventResponseProperty(property: JsonEditorProperty, value: unknown): boolean {
  return (
    isEventReference(property) || (isRecord(value) && property.properties.some(isEventReference))
  )
}

function collectEventPorts(
  properties: readonly JsonEditorProperty[],
  value: unknown,
  basePointer: string,
  result: FlowEventPortDefinition[]
) {
  for (const property of properties) {
    const propertyPointer = `${basePointer}/${escapePointerSegment(property.name)}`
    const exists = isRecord(value) && Object.prototype.hasOwnProperty.call(value, property.name)
    const childValue = exists ? value[property.name] : undefined
    if ((property.name === 'filters' || property.name.endsWith('_filters')) && isRecord(value)) {
      result.push({
        pointer: propertyPointer,
        label: property.title || property.name,
        kind: 'filter'
      })
    }
    if (exists && isEventResponseProperty(property, childValue)) {
      result.push({
        pointer: propertyPointer,
        label: property.title || lastPointerSegmentOf(propertyPointer),
        kind: property.name.toLowerCase() === 'trigger' ? 'trigger' : 'event-response'
      })
    }

    if (property.name === 'filters' || property.name.endsWith('_filters')) continue
    if (property.properties.length) {
      if (Array.isArray(childValue)) {
        childValue.forEach((item, index) =>
          collectEventPorts(property.properties, item, `${propertyPointer}/${index}`, result)
        )
      } else {
        collectEventPorts(property.properties, childValue, propertyPointer, result)
      }
    }
    if (property.items && Array.isArray(childValue)) {
      childValue.forEach((item, index) => {
        if (property.items?.properties.length)
          collectEventPorts(property.items.properties, item, `${propertyPointer}/${index}`, result)
      })
    }
  }
}

/** Find existing schema-declared event/trigger responses at every nested value. */
export function flowEventPortDefinitions(
  model: JsonEditorModel,
  value: unknown,
  basePointer: string
): FlowEventPortDefinition[] {
  const result: FlowEventPortDefinition[] = []
  collectEventPorts(model.properties, value, basePointer, result)
  // Runtime schemas can expose an array item through both `properties` and
  // `items.properties`; normalize duplicate pointers before rendering ports.
  const definitions = [
    ...new Map(result.map(definition => [definition.pointer, definition])).values()
  ]
  return definitions
    .filter(
      definition =>
        definition.kind === 'filter' ||
        !definitions.some(
          parent => parent.kind !== 'filter' && definition.pointer === `${parent.pointer}/event`
        )
    )
    .map(definition => {
      if (definition.kind === 'filter') return definition
      const owner = definition.pointer.endsWith('/event')
        ? definition.pointer.slice(0, definition.pointer.lastIndexOf('/'))
        : definition.pointer
      const filter = definitions.find(
        candidate =>
          candidate.kind === 'filter' &&
          candidate.pointer.slice(0, candidate.pointer.lastIndexOf('/')) === owner
      )
      return filter ? { ...definition, filterPointer: filter.pointer } : definition
    })
}
