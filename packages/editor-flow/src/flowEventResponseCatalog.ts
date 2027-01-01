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

/** Names and starting values of the responses that only list the component groups they change. */
const GROUP_CHANGES: Partial<Record<string, string>> = {
  add: 'Add component groups',
  remove: 'Remove component groups'
}

/** Event responses offered by the language server for an event definition, the most common first. */
export function flowEventResponseCatalog(
  model: JsonEditorModel | null
): FlowEventResponseCatalogEntry[] {
  return (model?.properties ?? [])
    .map(property => ({
      name: property.name,
      label: GROUP_CHANGES[property.name] ?? (property.title || property.name),
      description: property.description || property.markdown_description || '',
      value: GROUP_CHANGES[property.name] ? { component_groups: [] } : starterFor(property)
    }))
    .sort(
      (a, b) =>
        Number(b.name in GROUP_CHANGES) - Number(a.name in GROUP_CHANGES) ||
        a.label.localeCompare(b.label)
    )
}
