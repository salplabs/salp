import type { JsonEditorModel, JsonEditorProperty } from '@salplabs/protocol'
import { propertyStarter } from './flowPropertyEditorModel'

/** A schema-defined node users can place: an event response or a filter test. */
export type FlowEventResponseCatalogEntry = {
  name: string
  label: string
  description: string
  value: unknown
}

function starterFor(property: JsonEditorProperty): unknown {
  const starter = propertyStarter(property)
  if (Array.isArray(starter) && property.items) return [propertyStarter(property.items)]
  return starter ?? {}
}

/**
 * Event responses offered by the language server for an event definition.
 * Group changes are graph connections, not placeable nodes.
 */
export function flowEventResponseCatalog(
  model: JsonEditorModel | null
): FlowEventResponseCatalogEntry[] {
  return (model?.properties ?? [])
    .filter(property => property.name !== 'add' && property.name !== 'remove')
    .map(property => ({
      name: property.name,
      label: property.title || property.name,
      description: property.description || property.markdown_description || '',
      value: starterFor(property)
    }))
    .sort((a, b) => a.label.localeCompare(b.label))
}
