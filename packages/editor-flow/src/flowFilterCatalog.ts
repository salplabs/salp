import type { JsonEditorModel } from '@salpland/protocol'
import { readableName } from '@salpland/json-source'
import type { FlowEventResponseCatalogEntry } from './flowEventResponseCatalog'

/** Filter keys that compose child filters rather than test a value. */
export const FLOW_FILTER_GROUP_KEYS = ['all_of', 'any_of', 'none_of'] as const

export function flowFilterLabel(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Filters'
  const record = value as Record<string, unknown>
  const name =
    typeof record.test === 'string'
      ? record.test
      : FLOW_FILTER_GROUP_KEYS.find(key => key in record)
  return name ? readableName(name) : 'Filters'
}

/**
 * One library entry per filter test and logical group, read from the language
 * server's model of an empty filter object. Each test's own fields are
 * resolved later by the server once the test is set.
 */
export function flowFilterCatalog(model: JsonEditorModel | null): FlowEventResponseCatalogEntry[] {
  const properties = model?.properties ?? []
  const test = properties.find(property => property.name === 'test')
  const tests = (test?.value_options ?? []).flatMap(option =>
    typeof option.value === 'string'
      ? [
          {
            name: 'filters',
            label: flowFilterLabel({ test: option.value }),
            description: option.value,
            value: { test: option.value }
          }
        ]
      : []
  )
  const groups = properties
    .filter(property => (FLOW_FILTER_GROUP_KEYS as readonly string[]).includes(property.name))
    .map(property => ({
      name: 'filters',
      label: property.title || flowFilterLabel({ [property.name]: [] }),
      description: property.name,
      value: { [property.name]: [] }
    }))
  return [...tests, ...groups].sort((a, b) => a.label.localeCompare(b.label))
}

/** Every source field is visible on the card; grouped children have their own cards. */
export function flowFilterDetails(value: unknown): Array<{ label: string; value: string }> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return [{ label: 'value', value: JSON.stringify(value) ?? '' }]
  return Object.entries(value as Record<string, unknown>).map(([label, value]) => ({
    label,
    value:
      (FLOW_FILTER_GROUP_KEYS as readonly string[]).includes(label) && Array.isArray(value)
        ? `${value.length} filters: ${value.map(flowFilterLabel).join(', ')}`
        : (JSON.stringify(value) ?? '')
  }))
}
