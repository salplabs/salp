import type { JsonEditorProperty } from '@salpland/ide-runtime/protocol'

export function property(
  overrides: Partial<JsonEditorProperty> & Pick<JsonEditorProperty, 'name'>
): JsonEditorProperty {
  return {
    title: null,
    description: null,
    markdown_description: null,
    values: [],
    value_descriptions: {},
    value_options: [],
    types: [],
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
