import type { JsonEditorModel } from '@salplabs/protocol'
import { readableName } from '@salplabs/json-source'
import type { FlowEventResponseCatalogEntry } from './flowEventResponseCatalog'

/** Filter keys that compose child filters rather than test a value. */
const FLOW_FILTER_GROUP_KEYS: readonly string[] = ['all_of', 'any_of', 'none_of']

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
            label: option.value ? readableName(option.value) : 'Filters',
            description: option.value,
            value: { test: option.value }
          }
        ]
      : []
  )
  const groups = properties
    .filter(property => FLOW_FILTER_GROUP_KEYS.includes(property.name))
    .map(property => ({
      name: 'filters',
      label: property.title || readableName(property.name),
      description: property.name,
      value: { [property.name]: [] }
    }))
  return [...tests, ...groups].sort((a, b) => a.label.localeCompare(b.label))
}
