import type { JsonEditorProperty } from '@salplabs/protocol'

export function property(
  name: string,
  overrides: Partial<JsonEditorProperty> = {}
): JsonEditorProperty {
  return {
    name,
    title: null,
    values: [],
    value_descriptions: {},
    value_options: [],
    types: ['object'],
    default_snippets: [],
    deprecated: false,
    do_not_suggest: false,
    read_only: false,
    required: false,
    properties: [],
    items: null,
    ...overrides
  }
}
